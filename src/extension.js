const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

// ═══════════════════════════════════════════════════════════════════════
// CROSS-PLATFORM ARCHITECTURE:
//
// 1. Kill all Claude Code instances (force Ctrl+C + dispose)
// 2. Wait for full exit (2.5s)
// 3. Clear subscription credentials from OS credential store:
//    - macOS: Keychain (security command)
//    - Windows: Credential Manager (cmdkey command)
//    - Linux: libsecret/GNOME Keyring (secret-tool command)
// 4. Write ~/.claude/settings.json (safe now that Claude is dead)
// 5. Write API key script:
//    - Unix: ~/.claude/anthropic_key.sh (bash)
//    - Windows: ~/.claude/anthropic_key.bat (batch)
// 6. Launch `claude` in a fresh terminal with ANTHROPIC_API_KEY in env
//
// Key insights:
// - Writing settings.json is safe ONLY when Claude Code is not running.
// - Subscription OAuth tokens in the credential store must be cleared when
//   switching to API key mode, otherwise Claude uses them instead.
// - ANTHROPIC_API_KEY is passed via terminal env option (not inline
//   command) for reliable delivery and to avoid exposing the key.
// ═══════════════════════════════════════════════════════════════════════

let statusBarItem;
let currentMode = 'pro';
let isSwitching = false;
let outputChannel;

// ─── Paths ───────────────────────────────────────────────────────────
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const SETTINGS_FILE = path.join(CLAUDE_DIR, 'settings.json');
const PLATFORM = process.platform;
const API_KEY_SCRIPT = path.join(
  CLAUDE_DIR,
  PLATFORM === 'win32' ? 'anthropic_key.bat' : 'anthropic_key.sh'
);

// ─── Logging ─────────────────────────────────────────────────────────

function log(msg) {
  const ts = new Date().toLocaleTimeString();
  const line = `[${ts}] ${msg}`;
  console.log(line);
  if (outputChannel) outputChannel.appendLine(line);
}

// ─── Config (Extension's own storage) ────────────────────────────────

function getConfig() {
  return vscode.workspace.getConfiguration('claudeSwitcher');
}

function getSavedApiKey() {
  return getConfig().get('apiKey', '') || '';
}

function getSavedMode() {
  return getConfig().get('currentMode', 'pro');
}

async function saveMode(mode) {
  await getConfig().update('currentMode', mode, vscode.ConfigurationTarget.Global);
}

async function saveApiKey(key) {
  await getConfig().update('apiKey', key, vscode.ConfigurationTarget.Global);
}

// ─── Claude Settings.json (read/write ONLY when Claude is dead) ──────

function readClaudeSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    }
  } catch (err) {
    log(`readClaudeSettings ERROR: ${err.message}`);
  }
  return {};
}

function writeClaudeSettings(settings) {
  try {
    if (!fs.existsSync(CLAUDE_DIR)) {
      fs.mkdirSync(CLAUDE_DIR, { recursive: true });
    }
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');

    // Verify
    const verify = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    log(`writeClaudeSettings OK: ${JSON.stringify(verify)}`);
    return true;
  } catch (err) {
    log(`writeClaudeSettings ERROR: ${err.message}`);
    vscode.window.showErrorMessage(`Failed to write settings.json: ${err.message}`);
    return false;
  }
}

// ─── API Key Script ──────────────────────────────────────────────────

function writeApiKeyScript(apiKey) {
  try {
    if (!fs.existsSync(CLAUDE_DIR)) {
      fs.mkdirSync(CLAUDE_DIR, { recursive: true });
    }

    // Platform-specific script content
    const content = PLATFORM === 'win32'
      ? `@echo off\necho ${apiKey}`
      : `#!/bin/bash\necho "${apiKey}"\n`;

    // Platform-specific file options (Unix needs executable permissions)
    const options = PLATFORM === 'win32'
      ? { encoding: 'utf8' }
      : { mode: 0o700, encoding: 'utf8' };

    fs.writeFileSync(API_KEY_SCRIPT, content, options);
    log(`writeApiKeyScript OK: ${fs.existsSync(API_KEY_SCRIPT)} (${PLATFORM})`);
    return true;
  } catch (err) {
    log(`writeApiKeyScript ERROR: ${err.message}`);
    return false;
  }
}

function removeApiKeyScript() {
  try {
    if (fs.existsSync(API_KEY_SCRIPT)) {
      fs.unlinkSync(API_KEY_SCRIPT);
      log('removeApiKeyScript: Removed');
    }
  } catch (err) {
    log(`removeApiKeyScript ERROR: ${err.message}`);
  }
}

// ─── Subscription Credentials ────────────────────────────────────────

function clearSubscriptionCredentials() {
  try {
    if (PLATFORM === 'darwin') {
      // macOS Keychain
      execSync('security delete-generic-password -s "Claude Code-credentials" 2>/dev/null', {
        timeout: 5000,
      });
    } else if (PLATFORM === 'win32') {
      // Windows Credential Manager
      execSync('cmdkey /delete:Claude_Code-credentials 2>nul', {
        timeout: 5000,
        shell: true,
      });
    } else {
      // Linux - using secret-tool (libsecret/GNOME Keyring)
      execSync('secret-tool clear service "Claude Code-credentials" 2>/dev/null', {
        timeout: 5000,
      });
    }
    log(`clearSubscriptionCredentials: Removed (${PLATFORM})`);
  } catch (_) {
    log('clearSubscriptionCredentials: No entry found (or already removed)');
  }
}

// ─── Resolve API Key ─────────────────────────────────────────────────

async function resolveApiKey() {
  // 1. Check extension settings
  let apiKey = getSavedApiKey();
  if (apiKey) {
    log('resolveApiKey: From extension settings');
    return apiKey;
  }

  // 2. Check existing script
  try {
    if (fs.existsSync(API_KEY_SCRIPT)) {
      const content = fs.readFileSync(API_KEY_SCRIPT, 'utf8');
      // Match API key from both bash (echo "key") and batch (echo key) formats
      const match = content.match(/echo\s+["']?(sk-ant-[^"'\s\r\n]+)["']?/);
      if (match) {
        await saveApiKey(match[1]);
        log('resolveApiKey: From existing script');
        return match[1];
      }
    }
  } catch (_) {}

  // 3. Ask user
  log('resolveApiKey: Prompting user');
  apiKey = await vscode.window.showInputBox({
    prompt: 'Enter your Anthropic API key',
    placeHolder: 'sk-ant-api03-...',
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value || !value.trim()) return 'API key cannot be empty';
      if (!value.startsWith('sk-ant-')) return 'API key should start with sk-ant-';
      return null;
    },
  });

  if (!apiKey) return null;
  await saveApiKey(apiKey);
  return apiKey;
}

// ─── Status Bar ──────────────────────────────────────────────────────

function updateStatusBar() {
  if (isSwitching) {
    statusBarItem.text = '$(sync~spin) Claude: Switching...';
    statusBarItem.tooltip = 'Switching auth mode...';
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  } else if (currentMode === 'api') {
    statusBarItem.text = '$(key) Claude: API Key';
    statusBarItem.tooltip = 'Using API Key \u2014 Click to switch to Pro/Max Plan';
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  } else {
    statusBarItem.text = '$(account) Claude: Pro Plan';
    statusBarItem.tooltip = 'Using Pro/Max Plan \u2014 Click to switch to API Key';
    statusBarItem.backgroundColor = undefined;
  }
  statusBarItem.show();
}

// ─── Terminal Management ─────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getAllClaudeTerminals() {
  return vscode.window.terminals.filter((t) =>
    t.name.toLowerCase().includes('claude')
  );
}

async function killAllClaudeTerminals() {
  const terminals = getAllClaudeTerminals();
  log(`killTerminals: Found ${terminals.length}`);

  for (const terminal of terminals) {
    try {
      terminal.sendText('\x03', false); // Ctrl+C
      await sleep(300);
      terminal.dispose();
    } catch (_) {
      try { terminal.dispose(); } catch (__) {}
    }
  }

  // Critical: wait for Claude Code to fully exit and release file handles
  await sleep(2500);

  // Double-check no Claude processes are writing to settings
  log('killTerminals: Wait complete');
}

// ─── Switch Commands ─────────────────────────────────────────────────

async function switchToApi() {
  if (isSwitching) return;

  // Get key first (may show prompt)
  const apiKey = await resolveApiKey();
  if (!apiKey) {
    vscode.window.showWarningMessage('Switch cancelled \u2014 no API key provided.');
    return;
  }

  isSwitching = true;
  updateStatusBar();

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Claude Code Switcher',
        cancellable: false,
      },
      async (progress) => {
        // ── Step 1: Kill Claude Code completely ──
        progress.report({ message: 'Closing all Claude Code instances...' });
        await killAllClaudeTerminals();

        // ── Step 2: Clear subscription credentials from keychain ──
        progress.report({ message: 'Clearing subscription credentials...' });
        clearSubscriptionCredentials();

        // ── Step 3: Write files (Claude is dead, safe to write) ──
        progress.report({ message: 'Setting up API Key...' });

        // 3a: Write the key script
        if (!writeApiKeyScript(apiKey)) {
          vscode.window.showErrorMessage('Failed to create API key script!');
          return;
        }

        // 3b: Add apiKeyHelper to settings.json
        const settings = readClaudeSettings();
        settings.apiKeyHelper = PLATFORM === 'win32'
          ? '~/.claude/anthropic_key.bat'
          : '~/.claude/anthropic_key.sh';
        if (!writeClaudeSettings(settings)) {
          vscode.window.showErrorMessage('Failed to update settings.json!');
          return;
        }

        // 3c: Verify both files
        const verifySettings = readClaudeSettings();
        const scriptExists = fs.existsSync(API_KEY_SCRIPT);
        log(`switchToApi VERIFY: apiKeyHelper=${verifySettings.apiKeyHelper}, script=${scriptExists}`);

        if (!verifySettings.apiKeyHelper || !scriptExists) {
          vscode.window.showErrorMessage('File verification failed! Check logs.');
          return;
        }

        // ── Step 4: Save mode ──
        currentMode = 'api';
        await saveMode('api');

        // ── Step 5: Small extra wait to be safe ──
        await sleep(500);

        // ── Step 6: Final verify right before launch ──
        const finalCheck = readClaudeSettings();
        log(`switchToApi FINAL CHECK: ${JSON.stringify(finalCheck)}`);

        // ── Step 7: Launch Claude in new terminal with env var ──
        progress.report({ message: 'Launching Claude Code...' });

        const terminal = vscode.window.createTerminal({
          name: 'Claude Code',
          iconPath: new vscode.ThemeIcon('hubot'),
          env: { ANTHROPIC_API_KEY: apiKey },
        });
        terminal.show();
        await sleep(600);

        terminal.sendText('claude', true);
        log('switchToApi: Launched with ANTHROPIC_API_KEY in terminal env');

        await sleep(1500);
        progress.report({ message: 'Done! Claude Code is using API Key.' });
        await sleep(2000);
      }
    );
  } finally {
    isSwitching = false;
    updateStatusBar();
  }
}

async function switchToPro() {
  if (isSwitching) return;
  isSwitching = true;
  updateStatusBar();

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Claude Code Switcher',
        cancellable: false,
      },
      async (progress) => {
        // ── Step 1: Kill Claude Code completely ──
        progress.report({ message: 'Closing all Claude Code instances...' });
        await killAllClaudeTerminals();

        // ── Step 2: Clean up files (Claude is dead, safe to write) ──
        progress.report({ message: 'Switching to Pro/Max Plan...' });

        // 2a: Remove apiKeyHelper from settings.json
        const settings = readClaudeSettings();
        delete settings.apiKeyHelper;
        writeClaudeSettings(settings);

        // 2b: Remove the key script
        removeApiKeyScript();

        // 2c: Verify
        const verifySettings = readClaudeSettings();
        log(`switchToPro VERIFY: ${JSON.stringify(verifySettings)}`);

        // ── Step 3: Save mode ──
        currentMode = 'pro';
        await saveMode('pro');

        await sleep(500);

        // ── Step 4: Launch Claude in new terminal (no env var) ──
        progress.report({ message: 'Launching Claude Code...' });

        const terminal = vscode.window.createTerminal({
          name: 'Claude Code',
          iconPath: new vscode.ThemeIcon('hubot'),
        });
        terminal.show();
        await sleep(600);

        // Launch without any API key — forces subscription login
        terminal.sendText('claude', true);
        log('switchToPro: Launched without API key');

        await sleep(1500);
        progress.report({ message: 'Select option 1 (subscription) to login.' });
        await sleep(2500);
      }
    );
  } finally {
    isSwitching = false;
    updateStatusBar();
  }
}

async function toggleMode() {
  if (isSwitching) return;
  if (currentMode === 'api') {
    await switchToPro();
  } else {
    await switchToApi();
  }
}

async function setApiKey() {
  const apiKey = await vscode.window.showInputBox({
    prompt: 'Enter your Anthropic API key to save',
    placeHolder: 'sk-ant-api03-...',
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value || !value.trim()) return 'API key cannot be empty';
      if (!value.startsWith('sk-ant-')) return 'API key should start with sk-ant-';
      return null;
    },
  });
  if (apiKey) {
    await saveApiKey(apiKey);
    vscode.window.showInformationMessage('API key saved.');
  }
}

async function clearApiKey() {
  const hasSavedKey = getSavedApiKey().length > 0;
  const hasScript = fs.existsSync(API_KEY_SCRIPT);
  const settings = readClaudeSettings();
  const hasHelper = !!settings.apiKeyHelper;

  if (!hasSavedKey && !hasScript && !hasHelper) {
    vscode.window.showInformationMessage('No API key to clear.');
    return;
  }

  // Clear saved key from VS Code settings
  if (hasSavedKey) {
    await saveApiKey('');
    log('clearApiKey: Removed saved key from extension settings');
  }

  // Remove key script
  if (hasScript) {
    removeApiKeyScript();
  }

  // Remove apiKeyHelper from settings.json
  if (hasHelper) {
    delete settings.apiKeyHelper;
    writeClaudeSettings(settings);
  }

  // If currently in API mode, switch to Pro
  if (currentMode === 'api') {
    currentMode = 'pro';
    await saveMode('pro');
    updateStatusBar();
    log('clearApiKey: Switched to Pro mode');
  }

  vscode.window.showInformationMessage('API key cleared from all locations.');
  log('clearApiKey: Done');
}

async function showStatus() {
  const settings = readClaudeSettings();
  const hasSavedKey = getSavedApiKey().length > 0;
  const hasScript = fs.existsSync(API_KEY_SCRIPT);
  const hasHelper = !!settings.apiKeyHelper;

  const lines = [
    `Mode: ${currentMode === 'api' ? 'API Key' : 'Pro Plan'}`,
    `settings.json apiKeyHelper: ${hasHelper ? 'Yes' : 'No'}`,
    `anthropic_key.sh: ${hasScript ? 'Yes' : 'No'}`,
    `Saved key: ${hasSavedKey ? 'Yes' : 'No'}`,
    `Terminals: ${getAllClaudeTerminals().length}`,
  ];

  const action = await vscode.window.showInformationMessage(
    lines.join(' | '),
    'Switch Mode',
    'View Logs',
    'OK'
  );
  if (action === 'Switch Mode') await toggleMode();
  else if (action === 'View Logs') outputChannel.show();
}

// ─── Activation ──────────────────────────────────────────────────────

function activate(context) {
  outputChannel = vscode.window.createOutputChannel('Claude Code Switcher');
  context.subscriptions.push(outputChannel);
  log('═══ Extension activating ═══');

  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    50
  );
  statusBarItem.command = 'claudeSwitcher.toggleMode';
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeSwitcher.toggleMode', toggleMode),
    vscode.commands.registerCommand('claudeSwitcher.switchToPro', switchToPro),
    vscode.commands.registerCommand('claudeSwitcher.switchToApi', switchToApi),
    vscode.commands.registerCommand('claudeSwitcher.setApiKey', setApiKey),
    vscode.commands.registerCommand('claudeSwitcher.clearApiKey', clearApiKey),
    vscode.commands.registerCommand('claudeSwitcher.showStatus', showStatus)
  );

  // Restore mode
  currentMode = getSavedMode();
  updateStatusBar();

  // Auto-save any existing key on first run
  if (!getSavedApiKey()) {
    try {
      if (fs.existsSync(API_KEY_SCRIPT)) {
        const content = fs.readFileSync(API_KEY_SCRIPT, 'utf8');
        const match = content.match(/echo\s+["']?(sk-ant-[^"'\s]+)["']?/);
        if (match) {
          saveApiKey(match[1]);
          log(`Auto-saved key from script`);
        }
      }
    } catch (_) {}
  }

  log(`Activated. Mode: ${currentMode}`);
}

function deactivate() {
  if (statusBarItem) statusBarItem.dispose();
}

module.exports = { activate, deactivate };

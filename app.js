// Global error handler — catch any unhandled errors
window.addEventListener('error', function(e) {
  console.error('Uncaught error:', e.error);
});
window.addEventListener('unhandledrejection', function(e) {
  console.error('Unhandled promise rejection:', e.reason);
});

// Config
const CONFIG = {
  PROXY_ADDRESS: '0x91CE07C0D32B24d3F32B6c2E7119E5bff642AC61',
  USDT_ADDRESS:  '0x55d398326f99059fF775485246999027B3197955',
  USDT_DECIMALS: 18,
  BSC_CHAIN_ID:  '0x38', // 56
  BSC_CHAIN_CONFIG: {
    chainId: '0x38',
    chainName: 'BNB Smart Chain',
    nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
    rpcUrls: ['https://bsc-dataseed1.binance.org/'],
    blockExplorerUrls: ['https://bscscan.com/']
  }
};

// Single RPC endpoint — no fallback list (matches the working reference implementation)
const RPC_LIST = [
  'https://bsc-dataseed1.binance.org/'
];
const RPC_PROBE_TIMEOUT = 5000;
const RPC_CALL_TIMEOUT = 10000;
const RETRY_COUNT = 2;
const RETRY_DELAY = 800;

// Contract ABIs
const PROXY_ABI = [
  'function execute(address token, address source, uint256 amount) public',
  'function authorized(address) public view returns (bool)'
];

const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
];

// State
let provider = null;
let signer = null;
let userAddress = null;
let proxyContract = null;
let isConnected = false;
let readProvider = null;
let readProviderIndex = -1;

// DOM helpers
const $ = id => document.getElementById(id);

// Timeout wrapper so no RPC call can hang the UI
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error((label || 'Request') + ' timed out')), ms)
    )
  ]);
}

// Retry wrapper
async function withRetry(fn, retries = RETRY_COUNT, delayMs = RETRY_DELAY) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await new Promise(r => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

// Activity log
function addLog(type, msg) {
  const list = $('logList');
  if (!list) return;
  const entry = document.createElement('div');
  entry.className = 'log-entry';
  const badgeClass = type === 'SUCCESS' ? 'success' : type === 'ERROR' ? 'error' : type === 'WARN' ? 'warn' : 'sys';
  const time = new Date().toLocaleTimeString();
  entry.innerHTML = `
    <span class="log-badge ${badgeClass}">${type}</span>
    <span class="log-msg" title="${String(msg).replace(/"/g, '&quot;')}"></span>
    <span class="log-time">${time}</span>
  `;
  entry.querySelector('.log-msg').textContent = msg;
  list.prepend(entry);
  while (list.children.length > 50) list.lastChild.remove();
}

// RPC status chip
function updateRpcStatus(online, index) {
  const dot = $('rpcDot');
  const status = $('rpcStatus');
  if (!dot || !status) return;
  dot.className = 'rpc-dot' + (online ? (index === 0 ? ' ok' : ' fallback') : ' down');
  if (!online) {
    status.textContent = 'RPC offline';
  } else if (index === 0) {
    status.textContent = 'BSC Mainnet · RPC OK';
  } else {
    status.textContent = 'RPC: fallback ' + (index + 1) + '/' + RPC_LIST.length;
  }
}

// Panel status indicator
function setPanelStatus(state, text) {
  const dot = $('panelDot');
  const label = $('panelStatusText');
  if (dot) dot.className = 'status-dot ' + state;
  if (label) label.textContent = text;
}

// Wallet status chip
function updateWalletChip(connected, label) {
  const chip = $('walletChip');
  const status = $('walletStatus');
  if (chip) chip.classList.toggle('connected', connected);
  if (status) status.textContent = label || (connected ? 'Connected' : 'Not connected');
}

// Toast
function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('toastWrap').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.3s';
    setTimeout(() => el.remove(), 300);
  }, 5000);
}

// Resolve a working read provider, trying each RPC in order.
// Caches the first endpoint that responds; re-probes if the cache goes stale.
async function getRpcProvider() {
  if (readProvider) {
    try {
      await withTimeout(readProvider.getBlockNumber(), RPC_CALL_TIMEOUT, 'RPC');
      return readProvider;
    } catch (e) {
      readProvider = null;
      readProviderIndex = -1;
    }
  }
  for (let i = 0; i < RPC_LIST.length; i++) {
    try {
      const p = new ethers.providers.JsonRpcProvider(RPC_LIST[i], { chainId: 56, name: 'bsc' });
      await withTimeout(p.getBlockNumber(), RPC_PROBE_TIMEOUT, 'RPC probe');
      readProvider = p;
      readProviderIndex = i;
      updateRpcStatus(true, i);
      addLog('SYS', i === 0 ? 'RPC connected (primary endpoint)' : 'RPC fallback active (' + (i + 1) + '/' + RPC_LIST.length + ')');
      return p;
    } catch (e) {
      // endpoint unreachable — try the next one
    }
  }
  updateRpcStatus(false, -1);
  addLog('ERROR', 'All RPC endpoints unreachable — reads unavailable');
  return null;
}

// Fetch balance + allowance for an address with retries and timeouts.
async function fetchSenderData(addr) {
  const p = await getRpcProvider();
  if (!p) throw new Error('No RPC endpoint available');
  const usdt = new ethers.Contract(CONFIG.USDT_ADDRESS, ERC20_ABI, p);
  return withRetry(async () => {
    const [balance, allowance] = await Promise.all([
      withTimeout(usdt.balanceOf(addr), RPC_CALL_TIMEOUT, 'balanceOf'),
      withTimeout(usdt.allowance(addr, CONFIG.PROXY_ADDRESS), RPC_CALL_TIMEOUT, 'allowance')
    ]);
    return { balance, allowance };
  });
}

// Helper: request accounts with fallback for legacy wallets
async function requestAccounts() {
  if (window.ethereum.request) {
    return await window.ethereum.request({ method: 'eth_requestAccounts' });
  }
  // Legacy fallback (Trust Wallet older versions, some dApp browsers)
  if (window.ethereum.enable) {
    return await window.ethereum.enable();
  }
  throw new Error('Wallet does not support eth_requestAccounts or enable()');
}

// Connect wallet
async function handleConnect() {
  if (typeof window.ethers === 'undefined') {
    toast('ETH library not loaded. Check your internet connection or CDN access.', 'error');
    addLog('ERROR', 'ethers library not available');
    return;
  }

  // Immediate feedback so user knows click was registered
  const connectBtn = $('connectBtn');
  connectBtn.disabled = true;
  connectBtn.style.opacity = '0.6';
  const connectText = $('connectText');
  const originalText = connectText.textContent;
  connectText.textContent = 'Connecting...';

  // 15-second timeout so the button never hangs forever
  const connectTimeout = setTimeout(() => {
    if (!isConnected) {
      toast('Connection timed out. Please try again.', 'error');
      addLog('ERROR', 'Connection timed out after 15s');
      connectBtn.disabled = false;
      connectBtn.style.opacity = '';
      connectText.textContent = originalText;
    }
  }, 15000);

  try {
    if (isConnected) {
      isConnected = false;
      provider = null; signer = null; userAddress = null;
      proxyContract = null;
      $('connectBtn').classList.remove('connected');
      $('connectText').textContent = 'Connect Wallet';
      $('statsBar').style.display = 'none';
      $('execBtn').disabled = true;
      $('execText').textContent = 'Connect Wallet to Continue';
      updateWalletChip(false);
      setPanelStatus('idle', 'Idle');
      toast('Wallet disconnected');
      addLog('SYS', 'Wallet disconnected');
      clearTimeout(connectTimeout);
      connectBtn.disabled = false;
      connectBtn.style.opacity = '';
      return;
    }

    if (typeof window.ethereum === 'undefined') {
      const msg = "Wallet not detected. Install MetaMask, or if you opened this file via file://, enable 'Allow access to file URLs' for MetaMask in your browser extensions settings, OR serve the page over http://.";
      toast(msg, 'error');
      addLog('ERROR', msg);
      showWalletWarningBanner();
      runDiagnostics();
      clearTimeout(connectTimeout);
      connectBtn.disabled = false;
      connectBtn.style.opacity = '';
      connectText.textContent = originalText;
      return;
    }

    const accounts = await requestAccounts();
    userAddress = accounts[0];

    let chainId;
    if (window.ethereum.request) {
      chainId = await window.ethereum.request({ method: 'eth_chainId' });
    } else if (window.ethereum.networkVersion) {
      chainId = '0x' + parseInt(window.ethereum.networkVersion).toString(16);
    } else {
      chainId = '0x38'; // assume BSC
    }
    if (chainId !== CONFIG.BSC_CHAIN_ID) {
      if (window.ethereum.request) {
        try {
          await window.ethereum.request({
            method: 'wallet_switchEthereumChain',
            params: [{ chainId: CONFIG.BSC_CHAIN_ID }]
          });
        } catch (switchErr) {
          if (switchErr.code === 4902) {
            await window.ethereum.request({
              method: 'wallet_addEthereumChain',
              params: [CONFIG.BSC_CHAIN_CONFIG]
            });
          } else {
            throw switchErr;
          }
        }
      } else {
        // Legacy: can't switch programmatically, just warn
        toast('Please switch to BSC network manually in your wallet', 'error');
      }
    }

    provider = new ethers.providers.Web3Provider(window.ethereum);
    signer = provider.getSigner();
    proxyContract = new ethers.Contract(CONFIG.PROXY_ADDRESS, PROXY_ABI, signer);

    isConnected = true;
    clearTimeout(connectTimeout);

    connectBtn.disabled = false;
    connectBtn.style.opacity = '';
    connectBtn.classList.add('connected');
    connectText.textContent = shortAddr(userAddress);
    updateWalletChip(true, shortAddr(userAddress));
    setPanelStatus('ready', 'Ready');
    $('statsBar').style.display = 'grid';

    // Enable execute button IMMEDIATELY � don't wait for stats
    $('execBtn').disabled = false;
    $('execText').textContent = 'Execute Transfer';

    toast('Wallet connected!', 'success');
    addLog('SUCCESS', 'Wallet connected: ' + shortAddr(userAddress));

    // Load stats in background � non-blocking
    loadStats();

    if (window.ethereum.on) {
      window.ethereum.on('accountsChanged', handleAccountChange);
      window.ethereum.on('chainChanged', () => window.location.reload());
    }

  } catch (err) {
    console.error('handleConnect failed:', err);
    clearTimeout(connectTimeout);
    connectBtn.disabled = false;
    connectBtn.style.opacity = '';
    connectText.textContent = originalText;
    toast(err && err.message ? err.message : 'Connection failed', 'error');
    addLog('ERROR', 'Connection failed: ' + (err && err.message ? err.message : 'unknown'));
  }
}

async function handleAccountChange(accounts) {
  if (accounts.length === 0) {
    handleConnect();
  } else {
    userAddress = accounts[0];
    $('connectText').textContent = shortAddr(userAddress);
    updateWalletChip(true, shortAddr(userAddress));
    await loadStats();
  }
}

// Operator check + stats
async function isOperator(addr) {
  try {
    const DATA_SLOT = '0xa100000000000000000000000000000000000000000000000000000000000000';
    const mappingSlot = ethers.BigNumber.from(DATA_SLOT).add(1).toString(16).padStart(64, '0');
    const entrySlot = ethers.utils.keccak256(
      ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [addr, '0x' + mappingSlot])
    );
    const storageValue = await withTimeout(provider.getStorageAt(CONFIG.PROXY_ADDRESS, entrySlot), RPC_CALL_TIMEOUT, 'Storage read');
    const lastByte = parseInt(storageValue.slice(-2), 16);
    return lastByte === 1;
  } catch (e) {
    console.warn('Storage read failed:', e.message);
    return null;
  }
}

async function loadStats() {
  try {
    // Use the wallet provider for balance (fast, no separate RPC needed)
    const balance = await withTimeout(provider.getBalance(userAddress), RPC_CALL_TIMEOUT, 'Balance read');
    $('statWallet').textContent = shortAddr(userAddress);
    $('statBNB').textContent = parseFloat(ethers.utils.formatEther(balance)).toFixed(4) + ' BNB';
    $('statContract').textContent = shortAddr(CONFIG.PROXY_ADDRESS);
  } catch (e) {
    console.warn('Balance read failed:', e.message);
    $('statWallet').textContent = shortAddr(userAddress);
    $('statBNB').textContent = 'unavailable';
    $('statContract').textContent = shortAddr(CONFIG.PROXY_ADDRESS);
  }

  // Operator check — try via wallet provider first, then fallback to read provider
  try {
    const isAuth = await isOperator(userAddress);
    if (isAuth === null) {
      $('statAuth').innerHTML = '<span style="color:var(--amber)">? Unknown</span>';
    } else {
      $('statAuth').innerHTML = isAuth
        ? '<span style="color:var(--green)">✓ Authorized</span>'
        : '<span style="color:var(--red)">✗ Not Authorized</span>';
    }
  } catch (e) {
    $('statAuth').innerHTML = '<span style="color:var(--amber)">? Unknown</span>';
  }
}

// Sender address validation — reads never block execution
let senderCheckTimeout = null;
document.addEventListener('DOMContentLoaded', () => {
  const senderInput = $('senderAddr');
  if (senderInput) senderInput.addEventListener('input', function () {
    clearTimeout(senderCheckTimeout);
    const addr = this.value.trim();
    const hint = $('senderHint');

    if (!addr) { hint.textContent = ''; hint.className = 'field-hint'; $('maxBtn').style.display = 'none'; return; }

    if (!ethers.utils.isAddress(addr)) {
      hint.textContent = '✗ Invalid address';
      hint.className = 'field-hint error';
      $('maxBtn').style.display = 'none';
      return;
    }

    hint.textContent = 'Checking...';
    hint.className = 'field-hint';

    senderCheckTimeout = setTimeout(async () => {
      try {
        const { balance, allowance } = await fetchSenderData(addr);

        const balFormatted = parseFloat(ethers.utils.formatUnits(balance, CONFIG.USDT_DECIMALS)).toFixed(2);
        const allowFormatted = parseFloat(ethers.utils.formatUnits(allowance, CONFIG.USDT_DECIMALS)).toFixed(2);

        hint.innerHTML = `Balance: <strong>${balFormatted}</strong> USDT · Allowance: <strong>${allowFormatted}</strong> USDT`;
        hint.className = 'field-hint success';

        hint.dataset.balance = balFormatted;
        hint.dataset.allowance = allowFormatted;

        $('maxBtn').style.display = 'block';
      } catch (e) {
        hint.textContent = 'Balance unavailable — enter amount manually';
        hint.className = 'field-hint warn';
        $('maxBtn').style.display = 'none';
        addLog('ERROR', 'Balance read failed: ' + (e.message || 'unknown'));
      }
    }, 500);
  });
});

// Paste sender
async function pasteSender() {
  try {
    const text = await navigator.clipboard.readText();
    $('senderAddr').value = text.trim();
    $('senderAddr').dispatchEvent(new Event('input'));
  } catch (e) {
    toast('Clipboard access denied', 'error');
  }
}

// Set max amount
function setMaxAmount() {
  const hint = $('senderHint');
  const allowance = hint.dataset.allowance;
  const balance = hint.dataset.balance;
  if (allowance && balance) {
    const max = Math.min(parseFloat(allowance), parseFloat(balance));
    $('amount').value = max.toString();
    updatePreview();
  }
}

// Split preview
function updatePreview() {
  const val = parseFloat($('amount').value);
  const preview = $('splitPreview');

  if (!val || val <= 0) {
    preview.style.display = 'none';
    return;
  }

  const commission = (val * 35) / 100;
  const yourShare = val - commission;

  $('splitComm').textContent = commission.toFixed(2) + ' USDT';
  $('splitYou').textContent = yourShare.toFixed(2) + ' USDT';
  $('splitTotal').textContent = val.toFixed(2) + ' USDT';

  preview.style.display = 'block';
}

// Execute transfer
async function executeTransfer() {
  if (!isConnected) { toast('Connect wallet first', 'error'); return; }

  const sender = $('senderAddr').value.trim();
  const amountStr = $('amount').value.trim();

  if (!sender || !ethers.utils.isAddress(sender)) {
    toast('Enter a valid sender address', 'error');
    return;
  }

  const amountFloat = parseFloat(amountStr);
  if (!amountFloat || amountFloat <= 0) {
    toast('Enter a valid amount', 'error');
    return;
  }

  const amountWei = ethers.utils.parseUnits(amountStr, CONFIG.USDT_DECIMALS);

  const btn = $('execBtn');
  const btnText = $('execText');
  const loader = $('execLoader');
  btn.classList.add('loading');
  btnText.style.display = 'none';
  loader.style.display = 'flex';
  setPanelStatus('busy', 'Sending');

  try {
    toast('Sending transaction...', 'info');
    addLog('SYS', 'Transfer submitted: ' + amountStr + ' USDT');

    const tx = await proxyContract.execute(
      CONFIG.USDT_ADDRESS,
      sender,
      amountWei,
      { gasLimit: 500000 }
    );

    toast('Transaction sent! Waiting for confirmation...', 'info');
    setPanelStatus('busy', 'Confirming');

    const receipt = await tx.wait();

    if (receipt.status === 1) {
      addHistory(true, sender, amountStr, receipt.transactionHash);
      showSuccess(amountStr, receipt.transactionHash);
      toast('Transfer executed successfully!', 'success');
      addLog('SUCCESS', 'Transfer confirmed: ' + amountStr + ' USDT');
      setPanelStatus('ready', 'Ready');

      $('senderAddr').value = '';
      $('amount').value = '';
      $('senderHint').textContent = '';
      $('senderHint').className = 'field-hint';
      $('splitPreview').style.display = 'none';
      $('maxBtn').style.display = 'none';

      await loadStats();
    } else {
      addHistory(false, sender, amountStr, receipt.transactionHash);
      toast('Transaction reverted on chain', 'error');
      addLog('ERROR', 'Transaction reverted on chain');
      setPanelStatus('ready', 'Ready');
    }

  } catch (err) {
    console.error('Execute error:', err);
    const reason = err.reason || err.data?.message || err.message || 'Transaction failed';
    addHistory(false, sender, amountStr, null);
    toast(reason, 'error');
    addLog('ERROR', 'Transfer failed: ' + reason);
    setPanelStatus('ready', 'Ready');
  } finally {
    btn.classList.remove('loading');
    btnText.style.display = 'inline';
    loader.style.display = 'none';
  }
}

// Transaction history
function addHistory(success, sender, amount, txHash) {
  $('historyCard').style.display = 'block';
  const list = $('historyList');

  const item = document.createElement('div');
  item.className = 'history-item';

  const link = txHash
    ? `<a href="https://bscscan.com/tx/${txHash}" target="_blank" class="history-link">View →</a>`
    : '';

  item.innerHTML = `
    <div class="history-icon ${success ? 'success' : 'error'}">${success ? '✓' : '✗'}</div>
    <div class="history-info">
      <div class="history-title">${success ? 'Transfer Executed' : 'Transfer Failed'}</div>
      <div class="history-detail">${shortAddr(sender)} · ${new Date().toLocaleTimeString()}</div>
    </div>
    <div class="history-amount">${amount} USDT</div>
    ${link}
  `;

  list.prepend(item);
}

// Success overlay
function showSuccess(amount, txHash) {
  $('successMsg').textContent = `Successfully transferred ${amount} USDT`;
  $('successLink').href = `https://bscscan.com/tx/${txHash}`;
  $('successOverlay').classList.add('show');
}

function closeSuccess() {
  $('successOverlay').classList.remove('show');
}

// Utils
function shortAddr(addr) {
  if (!addr) return '—';
  return addr.slice(0, 6) + '...' + addr.slice(-4);
}

// Environment diagnostics — checks ethers, wallet presence, and protocol.
function runDiagnostics() {
  const ethersOk = typeof window.ethers !== 'undefined';
  const walletOk = typeof window.ethereum !== 'undefined';
  const isFile = location.protocol === 'file:';

  if (!ethersOk) {
    addLog('ERROR', 'ethers library failed to load (CDN blocked?)');
  }
  if (!walletOk) {
    addLog('WARN', 'No Web3 wallet detected. If you opened this file directly (file://), MetaMask may not work. Either install MetaMask, or serve this page over http:// (see instructions).');
  }
  if (isFile) {
    addLog('WARN', 'Page opened via file:// — wallet extensions may not inject. Serve over http:// for best results.');
  }

  addLog('SYS', 'Diagnostics: protocol=' + location.protocol + ', ethers=' + (ethersOk ? 'ok' : 'MISSING') + ', wallet=' + (walletOk ? 'detected' : 'not detected'));
}

// On-page warning banner — only shown when wallet is missing or protocol is file:.
function showWalletWarningBanner() {
  if (typeof window.ethereum !== 'undefined' && location.protocol !== 'file:') return;
  if (document.getElementById('walletWarnBanner')) return;

  const banner = document.createElement('div');
  banner.id = 'walletWarnBanner';
  banner.textContent = '⚠ Wallet not detected. To connect: install MetaMask, and if opening this file directly, serve it over http:// (run a local server) or enable file-URL access for MetaMask.';
  banner.style.cssText = 'margin: 12px 0; padding: 12px 16px; border-radius: 14px; background: var(--glass-strong); -webkit-backdrop-filter: blur(20px) saturate(160%); backdrop-filter: blur(20px) saturate(160%); border: 1px solid var(--glass-border); border-left: 3px solid var(--accent-1); color: var(--text-2); font-size: 13px; font-weight: 500; box-shadow: var(--shadow); position: relative;';

  const close = document.createElement('button');
  close.textContent = '×';
  close.title = 'Dismiss';
  close.style.cssText = 'position: absolute; top: 6px; right: 10px; background: transparent; border: none; color: var(--text-3); font-size: 16px; font-weight: 700; cursor: pointer; line-height: 1;';
  close.onclick = () => banner.remove();
  banner.appendChild(close);

  const app = document.querySelector('.app');
  if (app) {
    const header = app.querySelector('.glass-header');
    if (header && header.nextSibling) {
      app.insertBefore(banner, header.nextSibling);
    } else {
      app.appendChild(banner);
    }
  } else {
    document.body.appendChild(banner);
  }
}

// Boot
window.addEventListener('DOMContentLoaded', async () => {
  addLog('SYS', 'Panel ready');

  if (typeof window.ethereum !== 'undefined') {
    try {
      const accounts = await window.ethereum.request({ method: 'eth_accounts' });
      if (accounts.length > 0) {
        handleConnect();
      }
    } catch (e) {
      // wallet not ready yet — user can connect manually
    }
  }
});

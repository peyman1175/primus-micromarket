'use client';

import { useCallback, useEffect, useState } from 'react';
import { ethers } from 'ethers';
import {
  CHAIN_ID, CHAIN_ID_HEX, RPC_URL, EXPLORER, VERIFIER, TOKEN, MARKET,
  TOKEN_ABI, MARKET_ABI,
} from '../lib/config';

const fmt = (v) => ethers.formatUnits(v ?? 0n, 6);
const pct = (part, total) => (total > 0 ? Math.round((part / total) * 100) : 0);
// Parimutuel estimate for a new stake, before the 1% resolver bounty.
const estPayout = (stake, sidePool, totalPool) =>
  stake > 0 ? (stake * (totalPool + stake)) / (sidePool + stake) : 0;
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const BLOCKSCOUT = 'https://base-sepolia.blockscout.com';
const num = (v) => Number(v).toLocaleString('en-US');
const fmtNum = (v) => num(fmt(v));
const dateTime = (ms) => new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
// Bet amount: positive, at most 6 decimals (mUSDC precision).
const betError = (raw) => {
  const v = (raw ?? '10').toString().trim();
  if (!v) return 'Enter a bet amount, for example 10 or 2.5.';
  if (/^-/.test(v)) return 'Bet amount cannot be negative.';
  if (!/^\d+(\.\d+)?$/.test(v)) return 'Bet amount must be a number, for example 10 or 2.5.';
  if ((v.split('.')[1] || '').length > 6) return 'Bet amount can have at most 6 decimal places.';
  if (Number(v) <= 0) return 'Bet amount must be above 0.';
  return '';
};
const countdown = (deadlineSec, nowMs) => {
  const diff = deadlineSec * 1000 - nowMs;
  if (diff <= 0) return 'deadline passed';
  const mins = Math.floor(diff / 60000);
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  if (d > 0) return `${d}d ${h}h left`;
  if (h > 0) return `${h}h ${m}m left`;
  return `${m}m left`;
};

// Verified demo evidence, shown to every visitor (not only the browser that
// resolved the market). The full signed attestation is in the resolve
// transaction's calldata on BaseScan or Blockscout.
const DEMO_PROOFS = [
  { marketId: 1, repo: 'vercel/next.js', threshold: '144000', finalStars: '144067', outcome: 'YES won',
    resolveTx: '0xb3c724b8dcc4a6008691974663668887a2e492387f3d4d5d7e8fd624f0e3d933',
    claimTx: '0x490f0b65983628ed74cb39bdb00f6713e3fe9fd2e2aac8f0cc04c6edfeeab524' },
  { marketId: 2, repo: 'vercel/next.js', threshold: '144200', finalStars: '144078', outcome: 'NO won',
    resolveTx: '0x1096851f9d484b04c0d4759172c7080b5b62d90ff013fbd269c7018a559ca727',
    claimTx: '0x76e68ab3f78defe7e75d2ce3d6d6ea6a18bce9b81decd59eb0f9759f8b6a905e' },
  { marketId: 3, repo: 'vercel/next.js', threshold: '144100', finalStars: '144078', outcome: 'NO won',
    resolveTx: '0xee3322cf522c1234911917a12175bc71abc549c35b28a5149a7db4efe1a3d4b3',
    claimTx: '0x3880c1b0e6694261f9eeb3a920bce499ba317f2a567c1662b54fab3071dfcc36' },
];

export default function Page() {
  const [account, setAccount] = useState('');
  const [balance, setBalance] = useState(null);
  const [markets, setMarkets] = useState([]);
  const [loadingMarkets, setLoadingMarkets] = useState(true);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState(null); // { attestation, txHash, marketId }
  const [form, setForm] = useState({ repo: 'vercel/next.js', threshold: '', minutes: '10' });
  const [betAmt, setBetAmt] = useState({});
  const [touched, setTouched] = useState({});
  const [betTouched, setBetTouched] = useState({});
  const [now, setNow] = useState(() => Date.now());
  const [stars, setStars] = useState({}); // repo -> count | null (unavailable)
  const repoError = /^[\w.-]+\/[\w.-]+$/.test(form.repo.trim()) ? '' : 'Repo must look like owner/repo, for example vercel/next.js.';
  const thresholdError = /^\d+$/.test(form.threshold.trim()) && BigInt(form.threshold || '0') > 0n ? '' : 'Star threshold must be a whole number above 0.';
  const minutesNum = Number(form.minutes);
  const minutesError = Number.isInteger(minutesNum) && minutesNum >= 1 && minutesNum <= 10080 ? '' : 'Deadline must be between 1 and 10080 minutes (7 days).';
  const formValid = !repoError && !thresholdError && !minutesError;

  const readContracts = useCallback(() => {
    const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID);
    return {
      provider,
      token: new ethers.Contract(TOKEN, TOKEN_ABI, provider),
      market: new ethers.Contract(MARKET, MARKET_ABI, provider),
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const { token, market } = readContracts();
      const count = Number(await market.marketCount());
      const list = [];
      for (let id = 1; id <= count; id++) {
        const m = await market.getMarket(id);
        const entry = { id, ...Object.fromEntries(
          ['creator','repo','threshold','deadline','nonceHash','yesPool','noPool','resolved','yesWon','cancelled','finalStars','resolver','bountyPaid','distributable']
            .map((k) => [k, m[k]])) };
        if (account) {
          const [claimed, payout, yesStake, noStake] = await Promise.all([
            market.claimed(id, account),
            market.previewPayout(id, account),
            market.yesStake(id, account),
            market.noStake(id, account),
          ]);
          entry.claimed = claimed;
          entry.payout = payout;
          entry.myStake = yesStake + noStake;
        }
        list.push(entry);
      }
      setMarkets(list.reverse());
      if (account) setBalance(await token.balanceOf(account));
    } catch (e) {
      setStatus(`Read failed: ${e.message}`);
    } finally {
      setLoadingMarkets(false);
    }
  }, [account, readContracts]);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(t);
  }, []);

  // Current GitHub star count for open markets (public API, display only;
  // settlement always uses the Primus attestation, never this number).
  useEffect(() => {
    const repos = [...new Set(markets.filter((m) => !m.resolved && !m.cancelled).map((m) => m.repo))];
    let cancelled = false;
    repos.forEach(async (repo) => {
      try {
        const res = await fetch(`https://api.github.com/repos/${repo}`);
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (!cancelled && typeof data.stargazers_count === 'number') {
          setStars((prev) => ({ ...prev, [repo]: data.stargazers_count }));
        }
      } catch (_) {
        if (!cancelled) setStars((prev) => ({ ...prev, [repo]: null }));
      }
    });
    return () => { cancelled = true; };
  }, [markets]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('micromarket-last-proof');
      if (saved) setProof(JSON.parse(saved));
    } catch (_) {}
  }, []);

  async function signerContracts() {
    if (!window.ethereum) throw new Error('No wallet found. Install MetaMask or Rabby.');
    const provider = new ethers.BrowserProvider(window.ethereum);
    const net = await provider.getNetwork();
    if (Number(net.chainId) !== CHAIN_ID) {
      await window.ethereum.request({
        method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_ID_HEX }],
      });
    }
    const signer = await provider.getSigner();
    return {
      signer,
      address: await signer.getAddress(),
      token: new ethers.Contract(TOKEN, TOKEN_ABI, signer),
      market: new ethers.Contract(MARKET, MARKET_ABI, signer),
    };
  }

  async function run(label, fn) {
    setBusy(true); setStatus(`${label}…`);
    try {
      const msg = await fn();
      setStatus(msg || `${label} done.`);
      await refresh();
    } catch (e) {
      setStatus(`${label} failed: ${e.shortMessage || e.message}`);
    } finally { setBusy(false); }
  }

  const connect = () => run('Connect wallet', async () => {
    const { address } = await signerContracts();
    setAccount(address);
    return `Connected ${address} on Base Sepolia.`;
  });

  const faucet = () => run('Faucet', async () => {
    const { token } = await signerContracts();
    const tx = await token.faucet(); await tx.wait();
    return `Faucet done: ${EXPLORER}/tx/${tx.hash}`;
  });

  const createMarket = () => run('Create market', async () => {
    const repo = form.repo.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      throw new Error('Repo must look like owner/repo, for example vercel/next.js.');
    }
    if (!/^\d+$/.test(form.threshold.trim()) || BigInt(form.threshold) <= 0n) {
      throw new Error('Star threshold must be a whole number above 0.');
    }
    const minutes = Number(form.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      throw new Error('Deadline must be between 1 and 10080 minutes (7 days).');
    }
    const { market } = await signerContracts();
    const res = await fetch('/api/nonce', { method: 'POST' });
    const { nonceHash, blob, error } = await res.json();
    if (error) throw new Error(error);
    const deadline = Math.floor(Date.now() / 1000) + minutes * 60;
    const tx = await market.createMarket(repo, BigInt(form.threshold), deadline, nonceHash);
    const receipt = await tx.wait();
    let id = null;
    for (const log of receipt.logs) {
      try {
        const parsed = market.interface.parseLog(log);
        if (parsed?.name === 'MarketCreated') id = Number(parsed.args.marketId);
      } catch (_) {}
    }
    if (id) localStorage.setItem(`micromarket-blob-${id}`, blob);
    return `Market #${id} created. Keep this browser: the encrypted nonce blob for resolve is stored locally. Tx: ${EXPLORER}/tx/${tx.hash}`;
  });

  const bet = (id, yes) => run(`Bet ${yes ? 'YES' : 'NO'} on #${id}`, async () => {
    const rawAmount = (betAmt[id] ?? '10').toString().trim();
    if (!/^\d+(\.\d{1,6})?$/.test(rawAmount) || Number(rawAmount) <= 0) {
      throw new Error('Bet amount must be a number above 0, for example 10 or 2.5.');
    }
    const { token, market, address } = await signerContracts();
    const amount = ethers.parseUnits(rawAmount, 6);
    const allowance = await token.allowance(address, MARKET);
    if (allowance < amount) {
      const atx = await token.approve(MARKET, amount); await atx.wait();
    }
    const tx = await market.bet(id, yes, amount); await tx.wait();
    return `Bet placed. Tx: ${EXPLORER}/tx/${tx.hash}`;
  });

  const resolve = (id) => run(`Resolve #${id} with Primus proof`, async () => {
    const { market, address } = await signerContracts();
    const blob = localStorage.getItem(`micromarket-blob-${id}`);
    if (!blob) throw new Error('Nonce blob not found in this browser (market was created elsewhere).');
    setStatus('Generating Primus zkTLS proof (can take up to ~2 minutes)…');
    const res = await fetch('/api/proof', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketId: id, resolver: address, blob }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    setProof({ attestation: data.attestation, marketId: id, txHash: '' });
    const tx = await market.resolve(id, data.attestation);
    await tx.wait();
    const savedProof = { attestation: data.attestation, marketId: id, txHash: tx.hash };
    setProof(savedProof);
    try { localStorage.setItem('micromarket-last-proof', JSON.stringify(savedProof)); } catch (_) {}
    return `Resolved. Tx: ${EXPLORER}/tx/${tx.hash}`;
  });

  const claim = (id, refund) => run(refund ? `Refund #${id}` : `Claim #${id}`, async () => {
    const { market } = await signerContracts();
    const tx = refund ? await market.claimRefund(id) : await market.claim(id);
    await tx.wait();
    return `Done. Tx: ${EXPLORER}/tx/${tx.hash}`;
  });

  return (
    <main className="wrap">
      <header className="top">
        <div>
          <div className="logo">Micro<span>Market</span></div>
          <div className="byline">
            Built by{' '}
            <a href="https://x.com/Slytherin_salaz" target="_blank" rel="noreferrer">Slytherin_salaz</a>
            {' '}· Base Sepolia testnet
          </div>
        </div>
        <div className="row">
          {account && <span className="badge">{short(account)}{balance !== null ? ` · ${fmtNum(balance)} mUSDC` : ''}</span>}
          <button onClick={connect} disabled={busy}>{account ? 'Reconnect' : 'Connect wallet'}</button>
          {account && <button className="ghost" onClick={faucet} disabled={busy}>Faucet 1,000 mUSDC</button>}
        </div>
      </header>

      <section className="hero">
        <h1>Small markets. <em>zkTLS settlement.</em></h1>
        <p>
          Will a GitHub repo pass a star threshold by the deadline? Bet YES or NO with test
          mUSDC. After the deadline, a Primus zkTLS attestation of the GitHub API response is
          verified on-chain and the pool pays out — the resolver earns a 1% bounty.
        </p>
        <div className="stats" aria-label="Demo statistics">
          <div className="stat"><strong>{loadingMarkets ? '—' : (markets.filter((m) => m.resolved).length || DEMO_PROOFS.length)}</strong><span>markets resolved on-chain</span></div>
          <div className="stat"><strong>{DEMO_PROOFS.length}</strong><span>Primus proofs verified</span></div>
          <div className="stat"><strong>{loadingMarkets ? '—' : markets.filter((m) => !m.resolved && !m.cancelled).length}</strong><span>open market{markets.filter((m) => !m.resolved && !m.cancelled).length === 1 ? '' : 's'} now</span></div>
          <div className="stat"><strong>1%</strong><span>resolver bounty</span></div>
        </div>
        <p className="muted">
          Honest limits: this is not oracle-less or fully trustless. You trust the Primus
          attestor and GitHub&apos;s API, and resolution needs the backend holding the market&apos;s
          secret nonce. If nobody resolves within 7 days, stakes refund in full.
        </p>
      </section>

      <section className="card how" aria-labelledby="how-title">
        <h2 id="how-title">How it works</h2>
        <ol className="steps">
          <li><strong>1 · Create</strong><span>Pick a GitHub repo, a star threshold and a deadline. A secret nonce hash is stored on-chain.</span></li>
          <li><strong>2 · Bet</strong><span>Anyone stakes test mUSDC on YES or NO. Pools set the implied odds, parimutuel style.</span></li>
          <li><strong>3 · Prove</strong><span>After the deadline, Primus zkTLS attests the GitHub API star count, bound to this market and resolver.</span></li>
          <li><strong>4 · Settle</strong><span>The contract verifies the attestation on-chain, pays winners and gives the resolver a 1% bounty.</span></li>
        </ol>
      </section>

      {status && <div className="card status" role="status" aria-live="polite">{status}</div>}

      <section id="markets">
        <h2>Markets</h2>
        {loadingMarkets && (
          <div className="grid" aria-label="Loading markets from Base Sepolia" aria-busy="true">
            {[1, 2].map((i) => <div className="card market-card skeleton" key={i}><div className="sk sk-title" /><div className="sk sk-line" /><div className="sk sk-bar" /><div className="sk sk-line short" /></div>)}
          </div>
        )}
        {!loadingMarkets && markets.length === 0 && (
          <p className="muted">No markets yet. Create the first one below.</p>
        )}
        <div className="grid">
          {markets.map((m) => {
            const yes = Number(fmt(m.yesPool)), no = Number(fmt(m.noPool));
            const total = yes + no;
            const deadline = Number(m.deadline);
            const past = Date.now() / 1000 >= deadline;
            return (
              <article className="card market-card" key={m.id} style={{ margin: 0 }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>#{m.id} · {m.repo}</strong>
                  <span className={`badge ${m.cancelled ? 'badge-muted' : m.resolved ? (m.yesWon ? 'badge-yes' : 'badge-no') : past ? 'badge-wait' : 'badge-open'}`}>
                    {m.cancelled ? 'Cancelled' : m.resolved ? (m.yesWon ? '✓ YES won' : '✓ NO won') : past ? 'Awaiting proof' : '● Open'}
                  </span>
                </div>
                <p className="muted">
                  ≥ {num(m.threshold)} stars by {dateTime(deadline * 1000)} <span className="tz">(your local time)</span>
                  {m.resolved && <> · final stars: {num(m.finalStars)} · resolver {short(m.resolver)}</>}
                </p>
                {!m.resolved && !m.cancelled && (
                  <p className="hint">
                    {past ? 'Proof window open (deadline + 1 hour).' : <>⏳ {countdown(deadline, now)}</>}
                    {stars[m.repo] != null
                      ? <> · current stars: {num(stars[m.repo])} ({stars[m.repo] >= Number(m.threshold) ? 'already at/above threshold' : `${num(Number(m.threshold) - stars[m.repo])} to go`})</>
                      : stars[m.repo] === null ? ' · current stars unavailable right now' : ''}
                  </p>
                )}
                <div className="poolbar" role="img" aria-label={`YES pool ${pct(yes, total)} percent, NO pool ${pct(no, total)} percent`}>
                  <div className="yes" style={{ width: total ? `${(yes / total) * 100}%` : '0%' }} />
                </div>
                <div className="poolmeta">
                  <span className="yes-text">YES {num(yes)} mUSDC · {pct(yes, total)}%</span>
                  <span className="no-text">NO {num(no)} mUSDC · {pct(no, total)}%</span>
                </div>
                {!m.resolved && !m.cancelled && total > 0 && !betError(betAmt[m.id]) && (
                  <p className="hint">
                    Implied odds from pools: YES {pct(yes, total)}% · NO {pct(no, total)}%.
                    A {num(betAmt[m.id] ?? 10)} mUSDC bet returns ≈ {num(estPayout(Number(betAmt[m.id] ?? 10) || 0, yes, total).toFixed(2))} mUSDC on YES
                    or ≈ {num(estPayout(Number(betAmt[m.id] ?? 10) || 0, no, total).toFixed(2))} mUSDC on NO if that side wins (estimate, before the 1% resolver bounty).
                  </p>
                )}
                {!m.resolved && !m.cancelled && !past && (
                  <>
                    <label htmlFor={`bet-${m.id}`}>Bet amount (mUSDC)</label>
                    <input id={`bet-${m.id}`} type="number" min="0" step="any" inputMode="decimal"
                      value={betAmt[m.id] ?? '10'}
                      aria-invalid={!!(betTouched[m.id] && betError(betAmt[m.id]))}
                      aria-describedby={betTouched[m.id] && betError(betAmt[m.id]) ? `bet-error-${m.id}` : undefined}
                      onChange={(e) => { setBetAmt({ ...betAmt, [m.id]: e.target.value }); setBetTouched({ ...betTouched, [m.id]: true }); }} />
                    {betTouched[m.id] && betError(betAmt[m.id]) && (
                      <p className="field-error" role="alert" id={`bet-error-${m.id}`}>{betError(betAmt[m.id])}</p>
                    )}
                    <div className="row" style={{ marginTop: 10 }}>
                      <button className="yes-btn" aria-label={`Bet YES on market ${m.id}`} onClick={() => bet(m.id, true)} disabled={busy || !account || !!betError(betAmt[m.id])}>{account ? 'Bet YES' : 'Connect wallet to bet YES'}</button>
                      <button className="no" aria-label={`Bet NO on market ${m.id}`} onClick={() => bet(m.id, false)} disabled={busy || !account || !!betError(betAmt[m.id])}>{account ? 'Bet NO' : 'Connect wallet to bet NO'}</button>
                    </div>
                  </>
                )}
                {!m.resolved && !m.cancelled && past && (
                  <button onClick={() => resolve(m.id)} disabled={busy}>Resolve with Primus proof</button>
                )}
                {m.resolved && account && m.claimed && (
                  <span className="badge">Payout claimed ✓</span>
                )}
                {m.resolved && account && !m.claimed && m.payout > 0n && (
                  <button onClick={() => claim(m.id, false)} disabled={busy}>
                    Claim payout ({fmtNum(m.payout)} mUSDC)
                  </button>
                )}
                {m.resolved && account && !m.claimed && !(m.payout > 0n) && (
                  <p className="muted">No payout for this wallet on this market.</p>
                )}
                {m.resolved && !account && (
                  <p className="muted">Connect wallet to see your payout.</p>
                )}
                {(m.cancelled || (!m.resolved && Date.now() / 1000 > deadline + 7 * 86400)) &&
                  account && !m.claimed && m.myStake > 0n && (
                  <button className="ghost" onClick={() => claim(m.id, true)} disabled={busy}>
                    Claim refund ({fmtNum(m.myStake)} mUSDC)
                  </button>
                )}
                {(m.cancelled || (!m.resolved && Date.now() / 1000 > deadline + 7 * 86400)) &&
                  account && m.claimed && (
                  <span className="badge">Refund claimed ✓</span>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section className="card" id="create">
        <h2>Create a market</h2>
        <div className="grid">
          <div>
            <label>GitHub repo (owner/repo, exact case)</label>
            <input value={form.repo} onChange={(e) => { setForm({ ...form, repo: e.target.value }); setTouched({ ...touched, repo: true }); }} />
            {touched.repo && repoError && <p className="field-error" role="alert">{repoError}</p>}
          </div>
          <div>
            <label>Star threshold (YES wins at or above)</label>
            <input type="number" min="1" value={form.threshold}
              onChange={(e) => { setForm({ ...form, threshold: e.target.value }); setTouched({ ...touched, threshold: true }); }} placeholder="144,200" />
            {touched.threshold && thresholdError && <p className="field-error" role="alert">{thresholdError}</p>}
            <p className="hint">Tip: check the repo&apos;s current star count first and pick a threshold close to it, so the market stays genuinely uncertain.</p>
          </div>
          <div>
            <label>Deadline (minutes from now)</label>
            <input type="number" min="1" value={form.minutes}
              onChange={(e) => { setForm({ ...form, minutes: e.target.value }); setTouched({ ...touched, minutes: true }); }} />
            {touched.minutes && minutesError && <p className="field-error" role="alert">{minutesError}</p>}
            {!minutesError && <p className="hint">Deadline preview: {dateTime(Date.now() + minutesNum * 60000)} (your local time)</p>}
          </div>
        </div>
        <p className="muted">
          Proof window is deadline → deadline + 1 hour. For a demo, use a short deadline and
          resolve right after it passes.
        </p>
        <button onClick={createMarket} disabled={busy || !account || !formValid}>{account ? 'Create market' : 'Connect wallet to create'}</button>
      </section>

      <section className="card">
        <h2>Proof Inspector</h2>
        <p className="muted">
          Contracts on Base Sepolia:{' '}
          <a href={`${EXPLORER}/address/${MARKET}`} target="_blank" rel="noreferrer">MicroMarket</a>{' · '}
          <a href={`${EXPLORER}/address/${VERIFIER}`} target="_blank" rel="noreferrer">Primus verifier</a>{' · '}
          <a href={`${EXPLORER}/address/${TOKEN}`} target="_blank" rel="noreferrer">mUSDC</a>
        </p>
        <div className="table-wrap">
          <table className="evidence">
            <thead><tr><th>Market</th><th>Question</th><th>Final stars</th><th>Outcome</th><th>Resolve tx</th><th>Claim tx</th></tr></thead>
            <tbody>
              {DEMO_PROOFS.map((d) => (
                <tr key={d.marketId}>
                  <td>#{d.marketId}</td>
                  <td>{d.repo} ≥ {num(d.threshold)}</td>
                  <td>{num(d.finalStars)}</td>
                  <td><span className={`badge ${d.outcome.startsWith('YES') ? 'badge-yes' : 'badge-no'}`}>{d.outcome}</span></td>
                  <td><a href={`${EXPLORER}/tx/${d.resolveTx}`} target="_blank" rel="noreferrer">BaseScan {short(d.resolveTx)}</a>{' '}<a className="mirror" href={`${BLOCKSCOUT}/tx/${d.resolveTx}`} target="_blank" rel="noreferrer" aria-label={`Market ${d.marketId} resolve tx on Blockscout`}>Blockscout</a></td>
                  <td><a href={`${EXPLORER}/tx/${d.claimTx}`} target="_blank" rel="noreferrer">BaseScan {short(d.claimTx)}</a>{' '}<a className="mirror" href={`${BLOCKSCOUT}/tx/${d.claimTx}`} target="_blank" rel="noreferrer" aria-label={`Market ${d.marketId} claim tx on Blockscout`}>Blockscout</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted">
          Real Primus zkTLS attestations settled these markets on-chain. The full signed
          attestation for each market is in its resolve transaction&apos;s calldata on BaseScan or Blockscout.
        </p>
        {DEMO_PROOFS.map((d) => (
          <details key={`proof-${d.marketId}`} className="proof-details">
            <summary>Market #{d.marketId} proof details</summary>
            <ul className="muted">
              <li>Question: {d.repo} ≥ {num(d.threshold)} stars</li>
              <li>Final stars: {num(d.finalStars)} · Outcome: {d.outcome}</li>
              <li>Attestor: Primus zkTLS (proxytls), verified on-chain by the immutable-attestor verifier</li>
              <li>Binding: chainId 84532, MicroMarket contract, marketId {d.marketId}, secret nonce hash, resolver as recipient</li>
              <li>Resolve tx: <span className="mono">{d.resolveTx}</span></li>
              <li>Claim tx: <span className="mono">{d.claimTx}</span></li>
            </ul>
          </details>
        ))}
        {proof ? (
          <>
            <p className="muted">
              Market #{proof.marketId}
              {proof.txHash && <> · <a href={`${EXPLORER}/tx/${proof.txHash}`} target="_blank" rel="noreferrer">resolve tx on BaseScan</a></>}
            </p>
            <pre>{JSON.stringify(proof.attestation, null, 2)}</pre>
          </>
        ) : (
          <>
            <p className="muted">
              Resolve a market in this browser and its signed Primus attestation will also
              appear here, exactly as submitted on-chain.
            </p>
          </>
        )}
      </section>

      <footer>
        <nav className="footnav" aria-label="Footer">
          <a href="https://github.com/peyman1175/primus-micromarket" target="_blank" rel="noreferrer">GitHub repo</a>
          <a href={`${EXPLORER}/address/${MARKET}`} target="_blank" rel="noreferrer">Market contract</a>
          <a href={`${EXPLORER}/address/${VERIFIER}`} target="_blank" rel="noreferrer">Primus verifier</a>
          <a href={`${EXPLORER}/tx/${DEMO_PROOFS[2].resolveTx}`} target="_blank" rel="noreferrer">Latest resolve tx</a>
          <a href="https://x.com/Slytherin_salaz" target="_blank" rel="noreferrer">@Slytherin_salaz</a>
        </nav>
        Testnet only, mUSDC has no value. Settlement proof: Primus zkTLS (proxytls),
        verified by an immutable-attestor verifier contract with no admin key.
      </footer>
    </main>
  );
}

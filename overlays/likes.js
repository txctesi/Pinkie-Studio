(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  const requestedRefresh = Number(params.get('refresh') || 2);
  const pollInterval = Number.isFinite(requestedRefresh) && requestedRefresh > 0 ? Math.min(120, Math.max(1.5, requestedRefresh)) * 1000 : 2000;
  document.documentElement.classList.toggle('preview-mode', params.get('preview') === '1');
  const demo = params.get('demo') === '1';
  document.body.classList.toggle('is-demo', demo);
  document.getElementById('demo-flag').hidden = !demo;
  const board = document.querySelector('.board');
  board.dataset.refreshSeconds = String(pollInterval / 1000);
  const list = document.getElementById('leaderboard');
  const rows = Array.from({ length: 5 }, () => {
    const row = document.createElement('li'); row.className = 'entry empty';
    const avatar = document.createElement('span'); avatar.className = 'avatar';
    const initials = document.createElement('span'); initials.className = 'initials';
    const image = document.createElement('img'); image.alt = ''; image.decoding = 'async'; image.referrerPolicy = 'no-referrer';
    const picture = window.PinkieAvatars.create(avatar, image);
    avatar.append(initials, image);
    const person = document.createElement('div'); person.className = 'person';
    const name = document.createElement('span'); name.className = 'name'; name.dir = 'auto';
    const score = document.createElement('div'); score.className = 'score';
    const heart = document.createElement('span'); heart.className = 'heart'; heart.textContent = '♥'; heart.setAttribute('aria-hidden', 'true');
    const value = document.createElement('strong');
    score.append(heart, value); person.append(name, score); row.append(avatar, person); list.append(row);
    return { row, name, score, value, avatar, initials, image, picture };
  });
  function render(snapshot) {
    const verified = demo || (snapshot.status === 'live' && snapshot.session_verified !== false);
    const entries = verified && Array.isArray(snapshot.leaderboard) ? snapshot.leaderboard.slice(0, 5) : [];
    rows.forEach((row, index) => {
      const entry = entries[index]; row.row.classList.toggle('empty', !entry);
      row.name.textContent = entry ? entry.displayName || (entry.username ? '@' + entry.username : 'Viewer') : 'Waiting for likes';
      row.name.title = row.name.textContent;
      row.initials.textContent = entry ? window.PinkieAvatars.initial(row.name.textContent) : '·';
      const avatarUrls = [entry?.avatar, ...(Array.isArray(entry?.avatarUrls) ? entry.avatarUrls.slice(0, 3) : [])].flatMap(value => {
        if (typeof value !== 'string' || !value || value.length > 4096) return [];
        try {
          const parsed = new URL(value, location.href);
          if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) return [parsed.href];
          // Shipped samples are local files, only in explicit DEMO mode.
          if (demo && /^assets\/demo-avatar-[1-4]\.svg$/.test(value)) return [parsed.href];
        } catch { /* Invalid/missing image: keep the initials. */ }
        return [];
      });
      row.picture.set(entry ? entry.key || entry.username || 'row:' + index + ':' + row.name.textContent : 'empty:' + index, avatarUrls);
      row.value.textContent = entry && Number.isSafeInteger(entry.likes) && entry.likes >= 0 ? entry.likes.toLocaleString('en-US') : '—';
      row.score.setAttribute('aria-label', row.value.textContent + ' likes');
    });
    const labels = { live: 'LIVE', offline: 'OFFLINE', starting: 'WAITING', connecting: 'CONNECTING', reconnecting: 'RECONNECTING', error: 'UNAVAILABLE' };
    board.dataset.status = snapshot.status || 'starting';
    board.setAttribute('aria-label', 'Top five TikTok LIVE likes · ' + (demo ? 'DEMO' : labels[snapshot.status] || 'WAITING'));
  }
  render({ leaderboard: [], status: 'starting' });
  if (demo) {
    render({ status: 'live', leaderboard: [
      { username: 'demo.alex', displayName: 'Alex On Air', avatar: 'assets/demo-avatar-1.svg', likes: 12540 },
      { username: 'demo.luna', displayName: 'Luna ✨', avatar: 'assets/demo-avatar-2.svg', likes: 9820 },
      { username: 'demo.mira', displayName: 'Mira', avatar: 'assets/demo-avatar-3.svg', likes: 7650 },
      { username: 'demo.vlad', displayName: 'Vlad Music', avatar: 'assets/demo-avatar-4.svg', likes: 4310 },
      { username: 'demo.ana', displayName: 'Ana', likes: 2890 }
    ] });
    return;
  }
  async function poll() {
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 5000);
    let delay = pollInterval;
    try {
      const response = await fetch('api.php?action=tiktok', { cache: 'no-store', signal: controller.signal });
      const snapshot = await response.json();
      if (!response.ok || !snapshot.ok) throw new Error('TikTok unavailable');
      render(snapshot);
    } catch {
      delay = Math.max(pollInterval, 15000);
      render({ status: 'error', leaderboard: [] });
      board.setAttribute('aria-label', 'Top five TikTok LIVE likes · connection unavailable');
    } finally { clearTimeout(timeout); setTimeout(poll, delay); }
  }
  poll();
})();

(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  const bounded = (value, fallback, min, max) => {
    const number = Number(value); return value === null || !Number.isFinite(number) ? fallback : Math.min(max, Math.max(min, number));
  };
  const volume = bounded(params.get('volume'), 35, 0, 100) / 100;
  const duration = bounded(params.get('duration'), 6, 2, 20) * 1000;
  const soundsEnabled = params.get('sounds') !== '0';
  const preview = params.get('preview') === '1';
  document.documentElement.classList.toggle('preview-mode', preview);
  const counter = params.get('counter') === '1';
  const cursor = new window.PinkieMonitor.EventCursor();
  const tiktokCursor = new window.PinkieMonitor.EventCursor();
  const queue = [];
  let playing = false;
  let lastChannel = { handle: '@dj_pinkie' };
  const sounds = { increase: new Audio('assets/subscribe.wav'), decrease: new Audio('assets/unsubscribe.wav') };
  Object.values(sounds).forEach(sound => { sound.preload = 'auto'; sound.volume = volume; });
  const card = document.getElementById('alert');
  const audioStatus = document.getElementById('audio-status');
  document.getElementById('counter').classList.toggle('on', counter);
  document.getElementById('preview-tools').classList.toggle('on', preview);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const report = (kind, data) => {
    if (window.parent !== window) window.parent.postMessage({ pinkie: true, kind, ...data }, location.origin);
  };
  document.getElementById('unlock').addEventListener('click', async () => {
    try {
      const sound = sounds.increase; sound.currentTime = 0; await sound.play();
      audioStatus.textContent = 'Sound enabled. Volume: ' + Math.round(volume * 100) + '%.';
      report('audio', { ok: true });
    } catch { audioStatus.textContent = 'Audio playback is blocked. Check your browser permissions.'; }
  });
  async function playQueue() {
    if (playing) return;
    playing = true;
    while (queue.length) {
      const event = queue.shift();
      if (Date.now() / 1000 - event.receivedAt > 90) continue;
      const { down, title, label, actor, heart, isGift, value, image } = window.PinkieMonitor.describeEvent(event);
      card.classList.toggle('down', down);
      card.classList.toggle('gift-mode', isGift);
      card.classList.toggle('has-actor', Boolean(actor));
      document.getElementById('gift-value').textContent = value || '';
      document.getElementById('alert-actor').textContent = actor;
      const art = document.getElementById('alert-art');
      art.classList.toggle('heart-mode', heart);
      art.classList.toggle('gift-mode', isGift);
      const icon = document.getElementById('alert-icon');
      icon.onerror = isGift ? () => { icon.onerror = null; icon.src = 'assets/gift.svg'; } : null;
      icon.src = isGift ? image || 'assets/gift.svg' : heart ? 'assets/heart-me.svg' : 'assets/dj-pinkie.webp';
      icon.alt = isGift ? event.gift?.name || 'TikTok gift' : heart ? 'Rose gold Heart Me' : 'DJ Pinkie';
      document.getElementById('alert-title').textContent = title;
      document.getElementById('platform-label').textContent = label;
      document.getElementById('test').textContent = event.test ? 'TEST' : '';
      card.classList.add('show');
      if (soundsEnabled && volume > 0) {
        try { const sound = sounds[down ? 'decrease' : 'increase']; sound.currentTime = 0; await sound.play(); report('audio', { ok: true }); }
        catch { audioStatus.textContent = 'Click Enable sound to preview audio.'; report('audio', { ok: false }); }
      }
      await wait(duration);
      card.classList.remove('show');
      await wait(550);
    }
    playing = false;
  }
  async function poll() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('api.php?action=state', { cache: 'no-store', signal: controller.signal });
      const snapshot = await response.json();
      if (!snapshot.ok) throw new Error(snapshot.error?.message || 'Configurarea nu este finalizată.');
      if (snapshot.channel) lastChannel = snapshot.channel;
      document.getElementById('handle').textContent = lastChannel.handle || 'YouTube';
      document.getElementById('count').textContent = snapshot.counter === null ? '—' : Number(snapshot.counter).toLocaleString('en-US');
      document.getElementById('status-dot').classList.toggle('error', snapshot.status === 'error');
      const events = cursor.accept(snapshot);
      enqueue(events);
      report('state', { snapshot });
    } catch (error) {
      document.getElementById('status-dot').classList.add('error');
      report('error', { message: error.name === 'AbortError' ? 'Serverul răspunde prea greu.' : error.message });
    } finally { clearTimeout(timeout); setTimeout(poll, 3000); }
  }
  function enqueue(events) {
    const receivedAt = Date.now() / 1000;
    queue.push(...events.map(event => ({ ...event, receivedAt })));
    if (queue.length > 20) queue.splice(0, queue.length - 20);
    playQueue();
  }
  async function pollTikTok() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let delay = 1500;
    try {
      const response = await fetch('api.php?action=tiktok', { cache: 'no-store', signal: controller.signal });
      const snapshot = await response.json();
      if (!response.ok || !snapshot.ok) throw new Error(snapshot.error?.message || 'TikTok bridge unavailable.');
      enqueue(tiktokCursor.accept(snapshot));
      report('tiktok', { snapshot });
    } catch (error) {
      delay = 15000;
      report('tiktok-error', { message: error.name === 'AbortError' ? 'TikTok bridge timeout.' : error.message });
    } finally { clearTimeout(timeout); setTimeout(pollTikTok, delay); }
  }
  poll();
  if (params.get('tiktok') !== '0') pollTikTok();
})();

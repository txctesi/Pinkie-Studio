(() => {
  'use strict';
  const params = new URLSearchParams(location.search), demo = params.get('demo') === '1';
  document.documentElement.classList.toggle('preview', params.get('preview') === '1');
  document.getElementById('demo').hidden = !demo;
  const canvas = document.getElementById('jar'), context = canvas.getContext('2d'), stage = document.querySelector('.stage');
  const world = new window.PinkieJar.World(), cursor = new window.PinkieJar.Cursor(), images = new Map();
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  context.scale(2, 2);
  function artwork(stock) {
    let url = stock.kind === 'heartme' ? 'assets/heart-me.svg' : 'assets/gift.svg';
    if (demo && /^assets\/(demo-rose|gift|heart-me|jar-demo-star|jar-demo-diamond)\.svg$/.test(stock.image || '')) url = stock.image;
    else try { const parsed = new URL(stock.image); if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) url = parsed.href; } catch {}
    if (!images.has(url)) {
      const picture = new Image(); const item = { picture, loaded: false };
      picture.referrerPolicy = 'no-referrer'; picture.decoding = 'async';
      picture.onload = () => { item.loaded = true; };
      picture.onerror = () => { if (!item.fallback) { item.fallback = true; picture.src = stock.kind === 'heartme' ? 'assets/heart-me.svg' : 'assets/gift.svg'; } };
      images.set(url, item); picture.src = url;
    }
    return images.get(url);
  }
  function drawGift(body, ghost = false) {
    const pulse = body.pulse || 0, r = body.r * (1 + .16 * Math.sin(pulse * Math.PI)), item = artwork(body.stock);
    context.save(); context.translate(body.x, body.y); context.rotate(body.angle);
    if (pulse && !ghost) {
      context.strokeStyle = 'rgba(244,205,172,' + pulse * .65 + ')'; context.lineWidth = 1.5;
      context.beginPath(); context.arc(0, 0, r + 7 * (1 - pulse), 0, Math.PI * 2); context.stroke();
    }
    context.shadowColor = '#0009'; context.shadowBlur = 4; context.shadowOffsetY = 2;
    if (item.loaded) context.drawImage(item.picture, -r - 3, -r - 3, 2 * r + 6, 2 * r + 6);
    else { context.fillStyle = '#ddb599'; context.font = '18px Arial'; context.textAlign = 'center'; context.textBaseline = 'middle'; context.fillText('✧', 0, 1); }
    context.restore();
    if (!ghost && body.count > 1) {
      const number = body.count >= 100000 ? new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(body.count) : body.count.toLocaleString('en-US');
      const text = '×' + number, y = body.y + body.r * .55;
      context.save(); context.font = 'bold 10px Arial'; const width = context.measureText(text).width + 10;
      context.fillStyle = '#101710ee'; context.strokeStyle = '#dab294cc'; context.lineWidth = .7;
      context.beginPath(); context.roundRect(body.x - width / 2, y, width, 15, 5); context.fill(); context.stroke();
      context.fillStyle = '#f1cdb1'; context.textAlign = 'center'; context.textBaseline = 'middle'; context.fillText(text, body.x, y + 7.5); context.restore();
    }
  }
  function draw() {
    context.clearRect(0, 0, 480, 640);
    for (const g of world.ghosts) {
      const t = Math.min(1, g.elapsed / 1.15), ease = 1 - Math.pow(1 - t, 3);
      context.save(); context.globalAlpha = (1 - t) * .7;
      drawGift({ stock: g.stock, x: g.x + (g.target.x - g.x) * ease, y: g.y + (g.target.y - g.y) * ease, r: g.r * (1 - t * .8), angle: g.angle * (1 - ease) }, true);
      context.restore();
    }
    // New drops draw last, in front of the settled groups.
    for (const body of world.bodies) drawGift(body);
    stage.classList.toggle('compacting', !reduceMotion && world.effect > 0);
    canvas.dataset.pieces = String(world.bodies.length);
    canvas.dataset.compactions = String(world.compactions);
    canvas.dataset.compacted = String(world.compacted);
  }
  let previous = performance.now();
  function frame(now) {
    // Catch up a throttled Browser Source in small stable physics steps.
    const elapsed = Math.min((now - previous) / 1000, .5); previous = now;
    if (!reduceMotion) { const steps = Math.max(1, Math.ceil(elapsed / (1 / 60))); for (let i = 0; i < steps; i++) world.step(elapsed / steps); }
    draw(); requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  function accept(snapshot) {
    const update = cursor.accept(snapshot); if (!update) return;
    if (update.restore) world.restore(update.stocks);
    else {
      const stocks = new Map(update.stocks.map(stock => [stock.key, stock]));
      for (const event of update.events) if (stocks.has(event.key)) world.drop(stocks.get(event.key), event.count);
      if (reduceMotion && update.events.length) world.settle();
      world.metadata(update.stocks);
      // If a journal gap or malformed update caused a mismatch, restore the exact stock totals.
      if (world.count !== update.total) world.restore(update.stocks);
    }
    canvas.setAttribute('aria-label', 'LIVE gift jar · ' + update.total + ' gifts');
    canvas.dataset.gifts = String(update.total); canvas.dataset.pieces = String(world.bodies.length);
  }
  if (demo) {
    const stocks = [
      { key: 'rose', name: 'Rose', image: 'assets/demo-rose.svg', kind: 'gift', count: 26 },
      { key: 'heart', name: 'Heart Me', image: 'assets/heart-me.svg', kind: 'heartme', count: 18 },
      { key: 'star', name: 'Star', image: 'assets/jar-demo-star.svg', kind: 'gift', count: 13 },
      { key: 'diamond', name: 'Diamond', image: 'assets/jar-demo-diamond.svg', kind: 'gift', count: 9 }
    ];
    if (params.get('full') === '1') { stocks.forEach(s => s.count = 12); }
    world.restore(stocks);
    if (params.get('full') === '1' && !reduceMotion) setTimeout(() => { stocks[0].count += 45; world.drop(stocks[0], 45, 45); canvas.dataset.gifts = String(world.count); }, 1200);
    canvas.dataset.gifts = String(world.count); canvas.dataset.pieces = String(world.bodies.length);
    let index = 0;
    setInterval(() => { const stock = stocks[index++ % stocks.length], count = index % 4 === 0 ? 5 : 1; stock.count += count; world.drop(stock, count); if (reduceMotion) world.settle(); canvas.dataset.gifts = String(world.count); canvas.dataset.pieces = String(world.bodies.length); }, 2400);
    return;
  }
  async function poll() {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 5000);
    let delay = 1500;
    try {
      const response = await fetch('api.php?action=tiktok-jar', { cache: 'no-store', signal: controller.signal });
      const snapshot = await response.json(); if (!response.ok || !snapshot.ok) throw new Error('Jar unavailable'); accept(snapshot);
    } catch { delay = 5000; /* Keep this live's settled pile during a temporary interruption. */ }
    finally { clearTimeout(timeout); setTimeout(poll, delay); }
  }
  poll();
})();

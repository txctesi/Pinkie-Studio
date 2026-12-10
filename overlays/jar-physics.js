(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PinkieJar = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const left = y => y < 185 ? 112 : y < 255 ? 112 - (y - 185) / 2 : 77;
  const right = y => 480 - left(y);
  class World {
    constructor(random = Math.random) {
      this.random = random; this.bodies = []; this.serial = 0; this.limit = 320;
      this.compactions = 0; this.compacted = false; this.effect = 0; this.time = 0; this.ghosts = []; this.fullFor = 0;
    }
    clear() { this.bodies = []; this.compactions = 0; this.compacted = false; this.effect = 0; this.time = 0; this.ghosts = []; this.fullFor = 0; }
    get count() { return this.bodies.reduce((sum, body) => sum + body.count, 0); }
    body(stock, count) {
      const r = 18 + this.random() * 4;
      return { id: ++this.serial, key: stock.key, stock, count, r,
        x: 118 + r + this.random() * (244 - 2 * r), y: -28, vx: (this.random() - .5) * 110, vy: 35 + this.random() * 40,
        angle: (this.random() - .5) * 1.8, spin: (this.random() - .5) * 3,
        sleep: false, rest: 0, settled: 0, age: 0, group: false, pulse: 0 };
    }
    arrange(groups, animate) {
      if (!groups.length) return;
      // Settle a random scatter offscreen; there are no rows, columns or slots.
      const radius = Math.min(18, Math.sqrt(320 * 175 * .52 / (groups.length * Math.PI)));
      const pile = new World(this.random);
      pile.bodies = groups.map(body => {
        const r = Math.max(4, radius * (.88 + this.random() * .18));
        return { ...body, r, x: 110 + this.random() * 260, y: 420 + this.random() * 120,
          angle: (this.random() - .5) * 1.5, vx: (this.random() - .5) * 35, vy: 0,
          sleep: false, rest: 0, age: 2, tween: undefined };
      });
      for (let i = 0; i < 240; i++) pile.step(1 / 60, false);
      groups.forEach((body, index) => {
        const target = pile.bodies[index];
        body.group = true; body.sleep = true; body.vx = body.vy = body.spin = 0; body.rest = 0; body.age = 2;
        if (animate) body.tween = { x: body.x, y: body.y, r: body.r, angle: body.angle, tx: target.x, ty: target.y, tr: target.r, ta: target.angle, elapsed: 0, duration: 1.15 };
        else { body.x = target.x; body.y = target.y; body.r = target.r; body.angle = target.angle; delete body.tween; }
      });
    }
    compact(animate = true, force = false) {
      const selected = this.bodies.filter(b => (force || b.group || b.sleep || (b.age > 1.1 && b.y > 200)));
      if (!selected.length) return false;
      const map = new Map();
      for (const b of selected) {
        const old = map.get(b.key);
        if (old) {
          const total = old.count + b.count;
          old.x = (old.x * old.count + b.x * b.count) / total;
          old.y = (old.y * old.count + b.y * b.count) / total; old.count = total;
        } else map.set(b.key, { ...b, tween: undefined, group: true });
      }
      const ids = new Set(selected.map(b => b.id));
      this.bodies = this.bodies.filter(b => !ids.has(b.id));
      const groups = [...map.values()]; this.arrange(groups, animate); this.bodies.unshift(...groups);
      if (animate) this.ghosts = selected.slice(-128).map(b => ({ stock: b.stock, x: b.x, y: b.y, r: b.r, angle: b.angle, target: map.get(b.key), elapsed: 0 }));
      this.compacted = true; this.fullFor = 0;
      if (animate) { ++this.compactions; this.effect = 1.55; }
      return true;
    }
    makeSpace(stock) {
      if (this.bodies.length < this.limit) return null;
      // Memory cap batches an incoming burst; it never repacks the settled jar.
      const same = this.bodies.find(b => b.key === stock.key && !b.sleep) || this.bodies.find(b => b.key === stock.key);
      if (same) return same;
      for (let i = this.bodies.length - 1; i > 0; i--) {
        const twin = this.bodies.find((b, j) => j < i && b.key === this.bodies[i].key);
        if (twin) { twin.count += this.bodies[i].count; this.bodies.splice(i, 1); return null; }
      }
      const a = this.bodies[0], b = this.bodies.pop(); a.count += b.count;
      a.key = 'mixed'; a.stock = { key: 'mixed', name: 'Gifts', image: '', kind: 'gift' }; return null;
    }
    drop(stock, count, maxPieces = 12) {
      if (!Number.isSafeInteger(count) || count <= 0) return;
      const pieces = Math.min(count, Math.max(1, maxPieces)), base = Math.floor(count / pieces), extra = count % pieces;
      for (let i = 0; i < pieces; i++) {
        const quantity = base + (i < extra ? 1 : 0), batch = this.makeSpace(stock);
        if (batch) { batch.count += quantity; continue; }
        const body = this.body(stock, quantity);
        body.y -= i * (28 + this.random() * 14); this.bodies.push(body);
      }
    }
    restore(stocks) {
      this.clear();
      const valid = stocks.filter(stock => Number.isSafeInteger(stock.count) && stock.count > 0);
      const total = valid.reduce((n, stock) => n + stock.count, 0);
      if (total > this.limit) {
        // More gifts than can physically fit: rebuild the full historical jar.
        for (const stock of valid) this.bodies.push(this.body(stock, stock.count));
        this.compact(false, true); return;
      }
      for (const stock of valid) this.drop(stock, stock.count, stock.count);
      for (const body of this.bodies) Object.assign(body, {
        x: 102 + this.random() * 276, y: 280 + this.random() * 270,
        vx: (this.random() - .5) * 55, vy: 0, spin: (this.random() - .5) * 2
      });
      for (let i = 0; i < 300; i++) this.step(1 / 60, false);
      for (const body of this.bodies) { body.sleep = true; body.vx = body.vy = body.spin = 0; }
      // Restore silently: never replay old gifts as new events.
      if (this.isFull()) this.compact(false, true);
      this.effect = 0; this.compactions = 0; this.fullFor = 0;
    }
    isFull() {
      return this.bodies.some(body => body.age > 1.1 && body.y - body.r < 185 &&
        (body.sleep || body.rest > 8 || (body.touch && body.verticalMotion < 120)));
    }
    settle() {
      for (let i = 0; i < 300; i++) this.step(1 / 60, false);
      for (const body of this.bodies) { body.sleep = true; body.vx = body.vy = body.spin = 0; }
      if (this.isFull()) this.compact(false, true);
      this.effect = 0;
    }
    metadata(stocks) {
      const map = new Map(stocks.map(stock => [stock.key, stock]));
      for (const body of this.bodies) if (map.has(body.key)) body.stock = map.get(body.key);
    }
    step(dt, automatic = true) {
      dt = Math.min(1 / 30, Math.max(0, dt)); this.time += dt; this.effect = Math.max(0, this.effect - dt);
      for (const g of this.ghosts) g.elapsed += dt;
      this.ghosts = this.ghosts.filter(g => g.elapsed < 1.15);
      for (const body of this.bodies) {
        body.previousY = body.y;
        body.age += dt; body.pulse = Math.max(0, body.pulse - dt * 2.3); body.touch = false;
        if (body.tween) {
          const a = body.tween; a.elapsed += dt; const t = Math.min(1, a.elapsed / a.duration), smooth = 1 - Math.pow(1 - t, 3);
          body.x = a.x + (a.tx - a.x) * smooth; body.y = a.y + (a.ty - a.y) * smooth;
          body.r = a.r + (a.tr - a.r) * smooth; body.angle = a.angle + (a.ta - a.angle) * smooth;
          if (t === 1) delete body.tween; continue;
        }
        if (!body.sleep) {
          body.vy += 940 * dt; body.x += body.vx * dt; body.y += body.vy * dt;
          body.angle += body.spin * dt; body.vx *= .995; body.spin *= .997;
        }
      }
      for (let iteration = 0; iteration < 4; iteration++) {
        for (const body of this.bodies) {
          if (body.tween) continue;
          const min = left(body.y) + body.r, max = right(body.y) - body.r;
          if (body.x < min) { body.x = min; body.vx = Math.abs(body.vx) * .3; }
          if (body.x > max) { body.x = max; body.vx = -Math.abs(body.vx) * .3; }
          if (body.y + body.r >= 574) {
            body.y = 574 - body.r; body.touch = true;
            body.vy = Math.abs(body.vy) < 50 ? 0 : -Math.abs(body.vy) * .18; body.vx *= .87; body.spin *= .82;
          }
        }
        for (let i = 0; i < this.bodies.length; i++) for (let j = i + 1; j < this.bodies.length; j++) {
          const a = this.bodies[i], b = this.bodies[j]; if ((a.sleep && b.sleep)) continue;
          let dx = b.x - a.x, dy = b.y - a.y, distance = Math.hypot(dx, dy), span = a.r + b.r;
          if (distance >= span) continue;
          if (distance < .001) { const angle = a.id * 2.399963 + b.id * .754877; dx = Math.cos(angle) * .001; dy = Math.sin(angle) * .001; distance = .001; }
          const nx = dx / distance, ny = dy / distance, overlap = span - distance;
          const wa = a.sleep ? 0 : b.sleep ? 1 : .5, wb = b.sleep ? 0 : a.sleep ? 1 : .5;
          a.x -= nx * overlap * wa; a.y -= ny * overlap * wa; b.x += nx * overlap * wb; b.y += ny * overlap * wb;
          const relative = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
          if (relative < 0) {
            const impulse = -relative * 1.13;
            a.vx -= impulse * nx * wa; a.vy -= impulse * ny * wa; b.vx += impulse * nx * wb; b.vy += impulse * ny * wb;
          }
          if (ny > .2) a.touch = true; if (ny < -.2) b.touch = true;
          a.vx *= .985; b.vx *= .985; a.spin *= .96; b.spin *= .96;
        }
      }
      for (const body of this.bodies) {
        if (body.tween) continue;
        body.verticalMotion = dt > 0 ? Math.abs(body.y - body.previousY) / dt : 0;
        if (!body.sleep && body.touch && Math.hypot(body.vx, body.vy) < 17) {
          if (++body.rest > 36) { body.sleep = true; body.vx = body.vy = body.spin = 0; }
        } else body.rest = 0;
        body.settled = body.touch && Math.hypot(body.vx, body.vy) < 65 ? (body.settled || 0) + dt : Math.max(0, (body.settled || 0) - dt * .5);

      }
      if (automatic && !this.bodies.some(body => body.tween) && this.effect === 0) {
        this.fullFor = this.isFull() ? this.fullFor + dt : Math.max(0, this.fullFor - dt * 2);
        if (this.fullFor >= .65) this.compact(true);
      }

    }
  }
  class Cursor {
    constructor() { this.epoch = null; this.seq = 0; }
    accept(snapshot) {
      const jar = snapshot?.ok ? snapshot.jar : null;
      if (!jar || typeof jar.epoch !== 'string' || !Number.isSafeInteger(jar.seq) || !Array.isArray(jar.stocks)) return null;
      const events = (jar.events || []).filter(event => Number.isSafeInteger(event.seq) && event.seq > this.seq && event.seq <= jar.seq).sort((a, b) => a.seq - b.seq);
      const restore = this.epoch !== jar.epoch || jar.seq < this.seq || (jar.seq > this.seq && (!events.length || events[0].seq !== this.seq + 1 || events.length !== jar.seq - this.seq));
      this.epoch = jar.epoch; this.seq = jar.seq;
      return { restore, stocks: jar.stocks, events: restore ? [] : events, total: jar.total_gifts };
    }
  }
  return { World, Cursor, left, right };
});

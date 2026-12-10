(function (root) {
  'use strict';
  class EventCursor {
    constructor() { this.epoch = null; this.seq = 0; }
    accept(snapshot) {
      if (!snapshot || !snapshot.ok || typeof snapshot.epoch !== 'string') return [];
      const latest = Number(snapshot.seq) || 0;
      if (this.epoch !== snapshot.epoch) {
        this.epoch = snapshot.epoch; this.seq = latest;
        return []; // Never replay history when a source opens, reloads or resets.
      }
      const events = (snapshot.events || []).filter(event =>
        Number.isInteger(event.seq) && event.seq > this.seq && event.seq <= latest &&
        Number.isInteger(event.delta) && event.delta !== 0 &&
        event.at <= snapshot.server_time + 5 && event.at >= snapshot.server_time - 90
      ).sort((a, b) => a.seq - b.seq);
      this.seq = Math.max(this.seq, latest);
      return events;
    }
  }
  function describeEvent(event) {
    if (event.platform === 'tiktok') {
      const titles = { follow: 'New follower', heartme: 'Heart Me!', likes: `${Number(event.likes || 0).toLocaleString('en-US')} likes` };
      const actor = event.actor || {};
      if (event.type === 'gift') {
        const gift = event.gift || {};
        const count = Number.isSafeInteger(gift.count) && gift.count > 0 ? gift.count : 1;
        const price = Number.isSafeInteger(gift.unitCoins) && gift.unitCoins >= 0 ? gift.unitCoins : null;
        let image = '';
        try { const url = new URL(gift.image); if (url.protocol === 'https:' && !url.username && !url.password) image = url.href; } catch { /* Missing image uses the local gift icon. */ }
        if (event.test && gift.id === 'demo-rose') image = 'assets/demo-rose.svg';
        return { label: 'TIKTOK · GIFT', title: `${count.toLocaleString('en-US')} × ${gift.name || 'Gift'}`,
          value: price === null ? 'Value unavailable' : `(${count.toLocaleString('en-US')} × ${price.toLocaleString('en-US')} 🪙)`,
          actor: actor.displayName || (actor.username ? '@' + actor.username : 'Someone'),
          down: false, heart: false, isGift: true, image };
      }
      return { label: 'TIKTOK · DJ PINKIE', title: titles[event.type] || 'Thank you!', down: false,
        actor: actor.username ? '@' + actor.username : actor.displayName || 'Someone', heart: event.type === 'heartme', isGift: false, value: '' };
    }
    const amount = Math.abs(event.delta);
    return { label: 'YOUTUBE · DJ PINKIE', title: `${event.delta < 0 ? '−' : '+'}${amount.toLocaleString('en-US')} ${amount === 1 ? 'subscriber' : 'subscribers'}`, down: event.delta < 0, actor: '', heart: false, isGift: false, value: '' };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { EventCursor, describeEvent };
  else root.PinkieMonitor = { EventCursor, describeEvent };
})(typeof window === 'undefined' ? globalThis : window);

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PinkieAvatars = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const initial = name => [...String(name || '').replace(/^@/, '')].find(char => /[\p{L}\p{N}]/u.test(char))?.toUpperCase() || '·';
  function create(avatar, image, options = {}) {
    const clock = options.clock || Date.now;
    const setTimer = options.setTimer || setTimeout;
    const clearTimer = options.clearTimer || clearTimeout;
    let identity = null, urls = [], current = '', timer = null, loaded = false, retryAt = 0;
    const failed = new Set();
    function status(value) { avatar.dataset.state = value; }
    function cancel() { if (timer !== null) clearTimer(timer); timer = null; }
    function next() {
      cancel(); loaded = false; avatar.classList.remove('loaded');
      current = urls.find(url => !failed.has(url)) || '';
      if (!current) {
        image.removeAttribute('src'); status(urls.length ? 'unavailable' : 'missing');
        retryAt = clock() + 60000;
        return;
      }
      status('loading'); image.src = current;
      timer = setTimer(fail, 8000);
    }
    function fail() {
      if (!current || loaded) return;
      failed.add(current); next();
    }
    image.addEventListener('error', fail);
    image.addEventListener('load', () => {
      if (!current || image.getAttribute('src') !== current || !image.naturalWidth) return;
      cancel(); loaded = true; retryAt = 0; avatar.classList.add('loaded'); status('ready');
    });
    return {
      set(key, candidates) {
        const changed = identity !== key;
        if (changed) {
          cancel(); identity = key; failed.clear(); current = ''; loaded = false; retryAt = 0;
          avatar.classList.remove('loaded'); image.removeAttribute('src');
        }
        const nextUrls = [...new Set(candidates)].slice(0, 3);
        const same = JSON.stringify(urls) === JSON.stringify(nextUrls);
        urls = nextUrls;
        if ((loaded || timer !== null) && urls.includes(current)) return;
        if (!changed && same && !current && clock() < retryAt) return;
        if (clock() >= retryAt) failed.clear();
        next();
      }
    };
  }
  return { create, initial };
});

/* FYP shortlist, hook compilation, and popular audio.
   Popular and emerging tracks render inside the Audio Trends tab.
   Weekly update: replace the JSON files in fyp/ (shortlist.json, hooks.json,
   audio.json, embeds.json, manifest.json). Thumb paths in those files are
   relative to fyp/ (thumbs/<code>.jpg, videos/<code>_thumb.jpg) and are served
   from there. Playback of the reel itself never uses the local mp4 paths —
   video comes from a hosted copy, then /api/refresh-video (igembed.js), then
   the Instagram embed. The still is the card cover and the video poster.
   When embeds.json marks a reel as mode mp4 with mp4_present false, keep the
   cover and show an Open on Instagram link instead of the embed player.

   Saves go through the dashboard's Saved store. Discards and Watched marks
   travel with the same synced state blob. */
(function () {
  const WATCH_SECS = 3;
  const $id = (id) => document.getElementById(id);

  window.fypDiscardedData = window.fypDiscardedData && typeof window.fypDiscardedData === 'object' && !Array.isArray(window.fypDiscardedData)
    ? window.fypDiscardedData : {};
  window.fypWatched = window.fypWatched && typeof window.fypWatched === 'object' && !Array.isArray(window.fypWatched)
    ? window.fypWatched : {};

  let shortlist = [];
  let refSaved = [];
  let refInsp = [];
  let byUrl = {};
  let aspects = {};
  // Shortcode → cover URL. Embeds win; manifest posters fill gaps.
  let thumbByCode = {};
  let embedByCode = {};
  let hooksDoc = null;
  let audioDoc = null;
  let ready = false;
  let fypFP = '';
  let insightsFP = '';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function safePost(u) {
    return /^https:\/\/(www\.)?(instagram\.com|tiktok\.com)\//.test(String(u || '')) ? String(u) : '';
  }

  function handleOf(item) {
    const h = String((item && (item.creator || item.account)) || '').replace(/^@/, '').trim();
    return /^[\w.]{1,30}$/.test(h) ? h : '';
  }

  function platformOf(item) {
    const u = String((item && item.url) || '');
    if (item && item.platform === 'tiktok') return 'tiktok';
    if (/tiktok\.com/.test(u)) return 'tiktok';
    return 'instagram';
  }

  function itemDay(item) {
    const src = String((item && (item.foundVia || item.posted || item.boardWeek || item.date)) || '');
    const m = src.match(/\d{4}-\d{2}-\d{2}/);
    return m ? m[0] : '';
  }

  // "" is the Week · all option. A chosen week is an ISO Monday such as 2026-12-07.
  function selectedWeek() {
    const sel = document.getElementById('f-week');
    return sel && sel.value ? sel.value : '';
  }

  function itemWeek(item) {
    return (item && (item.week || item.boardWeek)) || '2026-12-07';
  }

  function postKey(p) {
    const url = String((p && p.url) || '');
    const ig = (typeof igCode === 'function' && igCode(url)) || (url.match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/) || [])[1];
    if (ig) return 'ig:' + ig;
    const tt = (typeof ttId === 'function' && ttId(url)) || (url.match(/\/video\/(\d+)/) || [])[1];
    if (tt) return 'tt:' + tt;
    return url;
  }

  function weekMap(doc) {
    if (doc && doc.weeks && typeof doc.weeks === 'object' && !Array.isArray(doc.weeks)) return doc.weeks;
    if (!doc) return {};
    const week = doc.weekOf || '2026-12-07';
    return { [week]: doc };
  }

  function includedWeeks(doc) {
    const cap = selectedWeek();
    return Object.keys(weekMap(doc)).filter((w) => !cap || w <= cap).sort();
  }

  function hookNorm(g) {
    const raw = (g && (g.normalized || g.hook)) || '';
    return String(raw).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function audioKey(t) {
    if (t && t.track_key) return String(t.track_key);
    return (String((t && t.title) || '') + '|' + String((t && t.artist) || '')).toLowerCase();
  }

  // Merge every week up to the one selected (or all of them). Same hook / same
  // track stays one card. Posts dedupe by shortcode. Counts are recomputed, so a
  // card moves between single-account and common, or Emerging and Popular, on its own.
  function mergeHooks(doc) {
    const buckets = weekMap(doc);
    const byNorm = new Map();
    includedWeeks(doc).forEach((week) => {
      ((buckets[week] && buckets[week].consolidated) || []).forEach((g) => {
        const norm = hookNorm(g);
        if (!norm) return;
        let card = byNorm.get(norm);
        if (!card) {
          card = { hook: g.hook, normalized: norm, posts: [], seen: new Set() };
          byNorm.set(norm, card);
        }
        (g.posts || []).forEach((p) => {
          const key = postKey(p);
          if (!key || card.seen.has(key)) return;
          card.seen.add(key);
          card.posts.push(Object.assign({}, p, { week: (p && p.week) || week }));
        });
      });
    });
    return Array.from(byNorm.values()).map((card) => {
      const creators = new Set(card.posts.map((p) => String(p.creator || '').toLowerCase()).filter(Boolean));
      return { hook: card.hook, normalized: card.normalized, posts: card.posts, count: card.posts.length, unique_accounts: creators.size };
    }).sort((a, b) => b.unique_accounts - a.unique_accounts || b.count - a.count || String(a.hook).localeCompare(String(b.hook)));
  }

  function tracksOf(bucket) {
    if (!bucket) return [];
    if (Array.isArray(bucket.tracks) && bucket.tracks.length) return bucket.tracks;
    return (bucket.popular || []).concat(bucket.near_threshold || []);
  }

  function mergeAudio(doc) {
    const buckets = weekMap(doc);
    const byKey = new Map();
    includedWeeks(doc).forEach((week) => {
      tracksOf(buckets[week]).forEach((t) => {
        const key = audioKey(t);
        if (!key || key === '|') return;
        let card = byKey.get(key);
        if (!card) {
          card = {
            title: t.title, artist: t.artist || '', audio_id: t.audio_id || null, track_key: t.track_key || key,
            labels_seen: [], matched_by: [], posts: [], seen: new Set(), labelSeen: new Set(), matchSeen: new Set()
          };
          byKey.set(key, card);
        }
        (t.labels_seen || []).forEach((l) => { if (l && !card.labelSeen.has(l)) { card.labelSeen.add(l); card.labels_seen.push(l); } });
        (t.matched_by || []).forEach((l) => { if (l && !card.matchSeen.has(l)) { card.matchSeen.add(l); card.matched_by.push(l); } });
        (t.posts || []).forEach((p) => {
          const pk = postKey(p);
          if (!pk || card.seen.has(pk)) return;
          card.seen.add(pk);
          card.posts.push(Object.assign({}, p, { week: (p && p.week) || week }));
        });
      });
    });
    return Array.from(byKey.values()).map((card) => {
      const creators = new Set(card.posts.map((p) => String(p.creator || '').toLowerCase()).filter(Boolean));
      return {
        title: card.title, artist: card.artist, audio_id: card.audio_id, track_key: card.track_key,
        labels_seen: card.labels_seen, matched_by: card.matched_by, posts: card.posts,
        post_count: card.posts.length, unique_accounts: creators.size
      };
    }).sort((a, b) => b.unique_accounts - a.unique_accounts || b.post_count - a.post_count || String(a.title).localeCompare(String(b.title)));
  }

  // @handle, or @handle (2) when that account has another reel on the same card.
  function handleLabel(creator, totals, seen) {
    const h = creator || '?';
    seen[h] = (seen[h] || 0) + 1;
    return '@' + h + (totals[h] > 1 ? ' (' + seen[h] + ')' : '');
  }

  function postChips(posts, extraFn) {
    const totals = {};
    (posts || []).forEach((p) => { const h = (p && p.creator) || '?'; totals[h] = (totals[h] || 0) + 1; });
    const seen = {};
    return (posts || []).map((p) => {
      const url = safePost(p && p.url);
      if (!url) return '';
      const label = handleLabel(p.creator, totals, seen);
      const extra = extraFn ? extraFn(p) : '';
      return '<li><button class="post-chip" type="button" data-popup-url="' + esc(url) + '" data-popup-creator="' + esc(p.creator || '') + '">' + esc(label) + extra + '</button></li>';
    }).join('');
  }

  // Newest day first. Within a day, later entries in the file come first,
  // so a post appended to shortlist.json lands at the top of that day.
  // An entry with no date inherits the date of the entries before it.
  function newestFirst(list) {
    let last = '';
    return list.map((item, i) => {
      const d = itemDay(item);
      if (d) last = d;
      return { item, day: d || last, i };
    }).sort((a, b) => {
      if (a.day !== b.day) return a.day < b.day ? 1 : -1;
      return b.i - a.i;
    }).map((x) => x.item);
  }

  function toSnapshot(item) {
    const url = safePost(item && item.url);
    const handle = handleOf(item);
    return {
      account: handle,
      url,
      hook: item.reason || item.hook || item.hook_field || item.caption || '',
      format: item.format || (/\/reel\//.test(url) ? 'Reel' : 'Post'),
      views: item.views || 0,
      likes: item.likes || 0,
      comments: item.comments || 0,
      engRate: item.engRate == null ? null : item.engRate,
      outlier: item.outlier || 0,
      hookTypes: item.hookTypes || [],
      triggers: item.triggers || [],
      visualStyles: item.visualStyles || [],
      audio: item.audio || '',
      audioLink: item.audioLink || '',
      audioDetected: !!item.audioDetected,
      notes: item.notes || '',
      date: itemDay(item),
      week: item.week || item.boardWeek || '2026-12-07',
      video: '',
      thumb: thumbFor(url) || item.thumb || '',
      platform: platformOf(item),
      videoText: item.videoText || '',
      fyp: true,
      verdict: item.verdict || '',
      foundVia: item.foundVia || '',
      reason: item.reason || item.hook || '',
      creator: handle
    };
  }

  function lookup(url) {
    if (byUrl[url]) return byUrl[url];
    const snap = window.fypDiscardedData[url];
    if (snap) return snap;
    return null;
  }

  function fypTrackUrl(url) {
    return !!(byUrl[url] || window.fypDiscardedData[url]);
  }

  function badgeHtml() {
    return '<span class="watched-badge" aria-label="Watched"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6.4l2.6 2.6L10 3.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>Watched</span>';
  }

  function fypBadgeHtml(url) {
    return window.fypWatched[url] ? badgeHtml() : '';
  }

  function verdictLabel(v) {
    const k = String(v || '').toLowerCase();
    if (k === 'ideal') return 'Ideal';
    if (k === 'maybe') return 'Maybe';
    if (k === 'not ideal' || k === 'not-ideal') return 'Not ideal';
    return '';
  }

  function profileHref(item) {
    const h = handleOf(item);
    if (!h) return '';
    return platformOf(item) === 'tiktok'
      ? 'https://www.tiktok.com/@' + encodeURIComponent(h)
      : 'https://www.instagram.com/' + encodeURIComponent(h) + '/';
  }

  function codeOf(url) {
    if (typeof igCode === 'function') {
      const c = igCode(url);
      if (c) return c;
    }
    const m = String(url || '').match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
    return m ? m[1] : '';
  }

  // embeds.json and manifest.json store paths relative to the fyp/ directory.
  function thumbSrc(rel) {
    const p = String(rel == null ? '' : rel).trim();
    if (!p || p === 'null') return '';
    if (/^https?:\/\//i.test(p)) return p;
    const clean = p.replace(/^\.\//, '').replace(/^\/+/, '');
    if (!clean || clean.indexOf('..') !== -1) return '';
    return clean.indexOf('fyp/') === 0 ? clean : 'fyp/' + clean;
  }

  function rememberThumb(code, rel) {
    if (!code || thumbByCode[code]) return;
    const src = thumbSrc(rel);
    if (src) thumbByCode[code] = src;
  }

  // Swipe-file stills (watchlist examples) live at the dashboard root, not under fyp/.
  function boardThumb(url) {
    let live = null;
    try { live = window.fypBoardPost && window.fypBoardPost(url); } catch (e) { live = null; }
    const rel = live && live.thumb;
    if (!rel || typeof rel !== 'string') return '';
    const p = rel.trim();
    if (/^https?:\/\//i.test(p)) return p;
    const clean = p.replace(/^\.\//, '');
    if (!clean || clean.indexOf('..') !== -1 || clean.charAt(0) === '/') return '';
    return clean;
  }

  function thumbFor(url) {
    const code = codeOf(url);
    if (code && thumbByCode[code]) return thumbByCode[code];
    return boardThumb(url);
  }

  function aspectOf(url) {
    const code = codeOf(url);
    const a = code && aspects[code];
    if (!a || !a.w || !a.h) return '';
    return a.w + ' / ' + a.h;
  }

  function coverHtml(url) {
    const src = thumbFor(url);
    if (!src) return '';
    return '<img class="fyp-cover" src="' + esc(src) + '" alt="" loading="lazy" onerror="this.remove()">';
  }

  function missingLocalMp4(url) {
    const rec = embedByCode[codeOf(url)];
    return !!(rec && rec.mode === 'mp4' && rec.mp4_present === false);
  }

  function openOnInstagramLink(url) {
    const a = document.createElement('a');
    a.className = 'fyp-open-ig';
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Open on Instagram';
    a.style.cssText = 'position:absolute;left:50%;bottom:16px;transform:translateX(-50%);z-index:8;' +
      'display:inline-flex;align-items:center;justify-content:center;padding:8px 12px;border-radius:8px;' +
      'background:rgba(12,13,15,.82);color:#ece7dd;font:700 11px/1.2 "JetBrains Mono",monospace;' +
      'letter-spacing:.08em;text-transform:uppercase;text-decoration:none;border:1px solid rgba(255,255,255,.18)';
    return a;
  }

  function showCoverFallback(media, url) {
    if (!media) return;
    clearLoading(media);
    media.querySelectorAll('video, iframe, .fyp-open-ig').forEach((n) => n.remove());
    media.classList.remove('playing');
    const play = media.querySelector('button.play');
    if (play) play.style.display = 'none';
    const ghost = media.querySelector('.fyp-ghost');
    if (ghost) ghost.style.display = 'none';
    let cover = media.querySelector('img.fyp-cover, img');
    const src = thumbFor(url);
    if (!cover && src) {
      cover = document.createElement('img');
      cover.className = 'fyp-cover';
      cover.alt = '';
      cover.src = src;
      media.insertBefore(cover, media.firstChild);
    }
    if (cover) {
      cover.style.display = 'block';
      if (!cover.classList.contains('fyp-cover')) {
        cover.style.cssText = 'width:100%;height:100%;max-height:90vh;object-fit:contain;display:block;background:#000';
      }
    }
    media.appendChild(openOnInstagramLink(url));
  }

  function cardHtml(item, mode) {
    const url = safePost(item.url);
    if (!url) return '';
    const handle = handleOf(item);
    const who = handle ? '@' + handle : 'Unknown';
    const href = profileHref(item);
    const verd = verdictLabel(item.verdict);
    const reason = item.reason || item.hook || item.hook_field || '';
    const via = item.foundVia || '';
    const day = itemDay(item);
    const plat = platformOf(item);
    const platName = plat === 'tiktok' ? 'TikTok' : 'Instagram';
    const postHref = safePost(url);
    const discarded = !!window.fypDiscardedData[url];
    const saved = window.fypSavedHas && window.fypSavedHas(url);
    const saveIco = (window.ICON && (saved ? window.ICON.saved : window.ICON.save)) || '';
    const ar = aspectOf(url);
    const acct = href
      ? '<a class="h" href="' + esc(href) + '" target="_blank" rel="noopener">' + esc(who) + '</a>'
      : '<span class="h">' + esc(who) + '</span>';
    return '<article class="card' + (saved ? ' saved' : '') + '" data-fyp="1" data-url="' + esc(url) + '" data-platform="' + esc(plat) + '">' +
      '<div class="media fyp-media"' + (ar ? ' style="--fyp-ar:' + ar + '"' : '') + '>' +
        fypBadgeHtml(url) +
        (verd ? '<div class="fmt">' + esc(verd) + '</div>' : '') +
        coverHtml(url) +
        '<div class="scrim"></div>' +
        '<div class="fyp-ghost"><span class="who">' + esc(who) + '</span></div>' +
        '<button class="play" type="button" aria-label="Play ' + esc(who) + '">' +
          (typeof playIcon === 'function' ? playIcon() : '') +
        '</button>' +
      '</div>' +
      '<div class="body">' +
        '<div class="acct">' + acct + '<span class="wk">' + esc(day) + '</span></div>' +
        (reason ? '<div class="hook">' + esc(reason) + '</div>' : '') +
        (via ? '<p class="found">' + esc(via) + '</p>' : '') +
        '<div class="actions">' +
          '<button class="act save' + (saved ? ' on' : '') + '" type="button" data-fyp-act="save">' + saveIco + (saved ? 'Saved' : 'Save') + '</button>' +
          '<button class="act dis' + (discarded ? ' on' : '') + '" type="button" data-fyp-act="discard">' + (discarded ? 'Restore' : 'Discard') + '</button>' +
          (postHref ? '<a class="act" href="' + esc(postHref) + '" target="_blank" rel="noopener">View ' + esc(platName) + '</a>' : '') +
        '</div>' +
      '</div></article>';
  }

  function fingerprint() {
    const savedBit = (u) => (window.fypSavedHas && window.fypSavedHas(u) ? 's' : '');
    const discBit = (u) => (window.fypDiscardedData[u] ? 'd' : '');
    const watchBit = (u) => (window.fypWatched[u] ? 'w' : '');
    const ids = shortlist.map((it) => (it.url || '') + itemWeek(it) + savedBit(it.url) + discBit(it.url) + watchBit(it.url));
    const disc = Object.keys(window.fypDiscardedData).sort().map((u) => u + watchBit(u) + savedBit(u));
    return selectedWeek() + '|' + ids.join(',') + '|' + disc.join(',');
  }

  function visibleShortlist() {
    const week = selectedWeek();
    return newestFirst(shortlist).filter((it) => {
      const url = it.url;
      if (!safePost(url)) return false;
      if (week && itemWeek(it) !== week) return false;
      if (window.fypDiscardedData[url]) return false;
      if (window.fypSavedHas && window.fypSavedHas(url)) return false;
      return true;
    });
  }

  function visibleRef(list) {
    const week = selectedWeek();
    return newestFirst(list).filter((it) => {
      if (!it || !safePost(it.url)) return false;
      if (week && itemWeek(it) !== week) return false;
      return true;
    });
  }

  function paintRef(sectionId, gridId, items) {
    const sec = $id(sectionId);
    const grid = $id(gridId);
    if (!sec || !grid) return;
    const rows = visibleRef(items);
    sec.hidden = rows.length === 0;
    grid.innerHTML = rows.map((it) => cardHtml(it, 'fyp')).join('');
  }

  function visibleDiscarded() {
    const week = selectedWeek();
    const rows = Object.keys(window.fypDiscardedData).map((url) => lookup(url) || window.fypDiscardedData[url]);
    return newestFirst(rows.filter((it) => it && (!week || itemWeek(it) === week)));
  }

  function renderLists() {
    const fp = fingerprint();
    const grid = $id('fyp-grid');
    const disc = $id('fyp-discarded-grid');
    const showing = $id('fyp-showing');
    const dshow = $id('fyp-discarded-showing');
    const kept = visibleShortlist();
    const gone = visibleDiscarded();
    const navFyp = $id('nav-fyp');
    const navDisc = $id('nav-discarded');
    if (navFyp) navFyp.textContent = String(kept.length);
    if (navDisc) navDisc.textContent = String(gone.length);
    if (showing) showing.textContent = kept.length ? (kept.length + ' posts · newest first') : '';
    if (dshow) dshow.textContent = gone.length ? (gone.length + ' discarded') : '';
    const emptyDisc = $id('fyp-discarded-empty');
    if (emptyDisc) emptyDisc.hidden = gone.length > 0;
    if (fp === fypFP && grid && grid.childElementCount) return;
    fypFP = fp;
    if (grid) {
      grid.innerHTML = kept.length
        ? kept.map((it) => cardHtml(it, 'fyp')).join('')
        : '<div class="empty">Nothing on the FYP right now. Saved and discarded posts live in those tabs.</div>';
    }
    if (disc) disc.innerHTML = gone.map((it) => cardHtml(it, 'discarded')).join('');
    paintRef('fyp-ref-saved', 'fyp-ref-saved-grid', refSaved);
    paintRef('fyp-ref-insp', 'fyp-ref-insp-grid', refInsp);
  }

  function hookItem(g, common) {
    const types = {};
    (g.posts || []).forEach((p) => { if (p && p.match_type) types[p.match_type] = 1; });
    const label = Object.keys(types).map((t) => t === 'word_by_word' ? 'word-by-word reveal' : 'holds on screen').join(' · ');
    const stats = common
      ? '<b>' + Number(g.unique_accounts) + ' accounts</b> · ' + Number(g.count) + ' posts'
      : (Number(g.count) > 1 ? Number(g.count) + ' posts · same account' : '1 account');
    const chips = postChips(g.posts, (p) => (
      common && p.raw_text && p.raw_text !== g.hook
        ? ' <span class="raw">“' + esc(p.raw_text) + '”</span>' : ''
    ));
    return '<li class="digest-item' + (common ? ' common' : '') + '"><div class="digest-quote">“' + esc(g.hook) + '”</div>' +
      '<div class="digest-stats">' + stats + (label ? ' · ' + esc(label) : '') + '</div>' +
      '<ul class="digest-posts">' + chips + '</ul></li>';
  }

  function audioItem(t) {
    const chips = postChips(t.posts);
    const labels = (t.labels_seen || []).filter(Boolean);
    return '<li class="digest-item"><div class="digest-title">' + esc(t.title || 'Untitled') + '</div>' +
      (t.artist ? '<div class="digest-artist">' + esc(t.artist) + '</div>' : '') +
      '<div class="digest-stats"><b>' + Number(t.unique_accounts) + ' accounts</b> · ' + Number(t.post_count) + ' posts' +
        (t.matched_by && t.matched_by.length ? ' · matched by ' + esc(t.matched_by.join(' + ')) : '') + '</div>' +
      '<ul class="digest-posts">' + chips + '</ul>' +
      (labels.length > 1 ? '<div class="digest-note">Instagram labels seen: ' + esc(labels.join(' / ')) + '</div>' : '') +
      '</li>';
  }

  function renderInsights() {
    const week = selectedWeek();
    const hooksMerged = mergeHooks(hooksDoc);
    const audioMerged = mergeAudio(audioDoc);
    const fp = week + '|' + hooksMerged.map((g) => g.normalized + ':' + g.posts.map(postKey).join('.')).join(';')
      + '|' + audioMerged.map((t) => t.track_key + ':' + t.posts.map(postKey).join('.')).join(';');
    if (fp === insightsFP) return;
    insightsFP = fp;
    const all = hooksMerged;
    const common = all.filter((g) => Number(g.unique_accounts) >= 2);
    const single = all.filter((g) => !(Number(g.unique_accounts) >= 2));
    const navH = $id('nav-hooks');
    if (navH) navH.textContent = String(all.length);
    const meta = $id('hookcomp-meta');
    const weekName = week && typeof weekLabel === 'function' ? weekLabel(week) : 'all weeks';
    if (meta) {
      meta.textContent = hooksDoc
        ? weekName + ' · ' + all.length + ' hooks · common needs 2+ accounts'
        : 'hooks.json is missing.';
    }
    const cn = $id('hookcomp-common-n');
    const sn = $id('hookcomp-single-n');
    if (cn) cn.textContent = common.length + (common.length === 1 ? ' hook' : ' hooks');
    if (sn) sn.textContent = single.length + (single.length === 1 ? ' hook' : ' hooks');
    const cl = $id('hookcomp-common');
    const sl = $id('hookcomp-single');
    if (cl) cl.innerHTML = common.length ? common.map((g) => hookItem(g, true)).join('')
      : '<li class="digest-empty">No hook is used by 2 or more different accounts yet.</li>';
    if (sl) sl.innerHTML = single.length ? single.map((g) => hookItem(g, false)).join('')
      : '<li class="digest-empty">No single-account hooks in this scan.</li>';

    const pop = audioMerged.filter((t) => Number(t.unique_accounts) >= 3);
    const emerging = audioMerged.filter((t) => Number(t.unique_accounts) === 2);
    const am = $id('popular-meta');
    if (am) {
      am.textContent = audioDoc
        ? weekName + ' · ' + pop.length + ' popular · ' + emerging.length + ' emerging'
        : 'audio.json is missing.';
    }
    const al = $id('popular-list');
    if (al) al.innerHTML = pop.length ? pop.map(audioItem).join('')
      : '<li class="digest-empty">No track has 3 or more different accounts yet.</li>';
    const em = $id('popular-emerging');
    const el = $id('popular-emerging-list');
    if (em) em.hidden = emerging.length === 0;
    if (el) el.innerHTML = emerging.map(audioItem).join('');
  }

  function renderFypViews() {
    if (!ready) return;
    renderLists();
    renderInsights();
  }

  function clearLoading(media) {
    const n = media.querySelector('.fyp-loading');
    if (n) n.remove();
  }

  async function attachStream(media, url, opts) {
    if (missingLocalMp4(url)) {
      showCoverFallback(media, url);
      return;
    }
    const plat = /tiktok\.com/.test(url) ? 'tiktok' : 'instagram';
    let src = '';
    try {
      if (typeof vidFor === 'function') src = vidFor({ url: url, video: '' }) || '';
    } catch (e) { src = ''; }
    if (!src) {
      try {
        const r = await fetch('/api/refresh-video?url=' + encodeURIComponent(url) + '&platform=' + plat);
        const j = await r.json();
        if (j && j.ok && j.video) src = j.video;
      } catch (e) { /* embed fallback below */ }
    }
    if (!media.isConnected) return;
    const modal = $id('modal');
    if (opts.modal && modal && modal.classList.contains('hidden')) return;
    clearLoading(media);
    if (src) {
      const vid = document.createElement('video');
      vid.className = 'vid';
      vid.controls = true;
      vid.playsInline = true;
      if (opts.autoplay) vid.autoplay = true;
      vid.preload = (typeof isStreamLink === 'function' && isStreamLink(src)) ? 'none' : 'metadata';
      vid.dataset.fypUrl = url;
      const poster = thumbFor(url);
      if (poster) vid.poster = poster;
      vid.src = src;
      vid.addEventListener('error', () => {
        if (typeof videoErrorFallback === 'function') {
          videoErrorFallback(vid, url, () => {
            vid.remove();
            if (!opts.modal) media.classList.remove('playing');
            if (typeof embedFor === 'function') embedFor(media, url, plat);
          });
        } else if (typeof embedFor === 'function') {
          vid.remove();
          embedFor(media, url, plat);
        }
      });
      media.appendChild(vid);
      const pr = vid.play();
      if (pr && pr.catch) pr.catch(() => {});
    } else if (typeof embedFor === 'function') {
      embedFor(media, url, plat);
    }
  }

  function playFyp(card) {
    const media = card.querySelector('.media');
    if (!media || media.classList.contains('playing')) return;
    const url = card.dataset.url;
    if (!safePost(url)) return;
    media.classList.add('playing');
    const spin = document.createElement('div');
    spin.className = 'fyp-loading';
    spin.textContent = 'Loading';
    media.appendChild(spin);
    attachStream(media, url, { autoplay: true, modal: false });
  }

  function paintModalActions(url) {
    const saveBtn = document.querySelector('#modal [data-fyp-act="save"]');
    const discBtn = document.querySelector('#modal [data-fyp-act="discard"]');
    const saved = window.fypSavedHas && window.fypSavedHas(url);
    const discarded = !!window.fypDiscardedData[url];
    if (saveBtn) {
      saveBtn.classList.toggle('on', !!saved);
      const ico = (window.ICON && (saved ? window.ICON.saved : window.ICON.save)) || '';
      saveBtn.innerHTML = ico + (saved ? 'Saved' : 'Save');
    }
    if (discBtn) {
      discBtn.classList.toggle('on', discarded);
      discBtn.textContent = discarded ? 'Restore' : 'Discard';
    }
  }

  function openDigestModal(raw) {
    const base = raw && raw.url ? raw : null;
    if (!base) return;
    const url = safePost(base.url);
    if (!url) return;
    const known = lookup(url);
    const item = known ? Object.assign({}, known, base.creator && !known.creator ? { creator: base.creator } : {}) : base;
    if (base.creator && !item.creator) item.creator = base.creator;
    const live = window.fypBoardPost && window.fypBoardPost(url);
    const handle = handleOf(item) || (live && live.account) || handleOf(base) || '';
    const plat = platformOf(item);
    const platName = plat === 'tiktok' ? 'TikTok' : 'Instagram';
    const verd = verdictLabel(item.verdict);
    const onScreen = item.videoText || (live && live.videoText) || '';
    const caption = item.caption || '';
    const audio = item.audio || (live && live.audio) || '';
    const why = item.reason || item.hook_field || item.hook || (live && live.hook) || '';
    const notes = item.notes || (live && live.notes) || '';
    const modal = $id('modal');
    if (!modal) return;
    if (typeof stopAllMedia === 'function') stopAllMedia();
    if (typeof stopVideos === 'function') stopVideos(modal);
    const watched = window.fypWatched[url] ? '<p class="watched-line">Watched</p>' : '';
    const metrics = (live && (live.views || live.likes || live.comments))
      ? '<div class="metrics"><div class="m"><b>' + (typeof fmtN === 'function' ? fmtN(live.views) : live.views) + '</b>views</div>' +
        '<div class="m"><b>' + (typeof fmtN === 'function' ? fmtN(live.likes) : live.likes) + '</b>likes</div>' +
        '<div class="m"><b>' + (typeof fmtN === 'function' ? fmtN(live.comments) : live.comments) + '</b>comments</div></div>'
      : ((item.views || item.likes || item.comments)
        ? '<div class="metrics"><div class="m"><b>' + (typeof fmtN === 'function' ? fmtN(item.views || 0) : (item.views || 0)) + '</b>views</div>' +
          '<div class="m"><b>' + (typeof fmtN === 'function' ? fmtN(item.likes || 0) : (item.likes || 0)) + '</b>likes</div>' +
          '<div class="m"><b>' + (typeof fmtN === 'function' ? fmtN(item.comments || 0) : (item.comments || 0)) + '</b>comments</div></div>'
        : '');
    const saveIco = (window.ICON && window.ICON.save) || '';
    const igIco = (window.ICON && window.ICON.ig) || '';
    modal.dataset.url = url;
    modal.innerHTML = '<div class="modal-card">' +
      '<div class="modal-media"><button class="modal-close" id="m-close" type="button" aria-label="Close">✕</button>' +
        '<div class="fyp-loading">Loading</div></div>' +
      '<div class="modal-body">' +
        watched +
        '<div class="acct"><span class="h">@' + esc(handle || 'Unknown') + '</span>' +
          (verd ? '<span class="wk">' + esc(verd) + '</span>' : '') + '</div>' +
        (why ? '<div class="hook">' + esc(why) + '</div>' : '') +
        (onScreen && onScreen !== why ? '<div class="vtext"><span class="lab">On-screen</span><span class="tx">' + esc(onScreen) + '</span></div>' : '') +
        (audio ? '<div class="audio"><span>' + esc(audio) + '</span></div>' : '') +
        (caption ? '<div class="notes">' + esc(caption.length > 500 ? caption.slice(0, 500) + '…' : caption) + '</div>' : '') +
        (!caption && notes ? '<div class="notes">' + esc(notes) + '</div>' : '') +
        (item.foundVia ? '<p class="found">' + esc(item.foundVia) + '</p>' : '') +
        metrics +
        '<a class="btn-ig" href="' + esc(url) + '" target="_blank" rel="noopener">' + igIco + 'View on ' + esc(platName) + '</a>' +
        '<div class="actions">' +
          '<button class="act save" type="button" data-fyp-act="save">' + saveIco + 'Save</button>' +
          '<button class="act dis" type="button" data-fyp-act="discard">Discard</button>' +
        '</div>' +
      '</div></div>';
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    const closeBtn = $id('m-close');
    if (closeBtn) closeBtn.onclick = () => { if (typeof closeModal === 'function') closeModal(); };
    paintModalActions(url);
    const media = modal.querySelector('.modal-media');
    if (media) attachStream(media, url, { autoplay: true, modal: true });
    if (closeBtn) closeBtn.focus();
  }

  function playedSeconds(v) {
    let total = 0;
    const r = v.played;
    if (!r) return 0;
    for (let i = 0; i < r.length; i++) total += r.end(i) - r.start(i);
    return total;
  }

  function markWatched(url, seconds) {
    if (!url || window.fypWatched[url]) return;
    window.fypWatched[url] = { at: new Date().toISOString(), seconds: Math.round(seconds * 10) / 10 };
    document.querySelectorAll('.card').forEach((card) => {
      if (card.dataset.url !== url || card.querySelector('.watched-badge')) return;
      const media = card.querySelector('.media');
      if (media) media.insertAdjacentHTML('afterbegin', badgeHtml());
    });
    const modal = $id('modal');
    if (modal && modal.dataset.url === url) {
      const body = modal.querySelector('.modal-body');
      if (body && !body.querySelector('.watched-line')) {
        body.insertAdjacentHTML('afterbegin', '<p class="watched-line">Watched</p>');
      }
    }
    fypFP = fingerprint();
    if (typeof saveLocal === 'function') saveLocal();
    if (typeof persistState === 'function') persistState();
  }

  document.addEventListener('timeupdate', (e) => {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    const url = v.dataset.fypUrl;
    if (!url || window.fypWatched[url]) return;
    if (v.paused || v.seeking) return;
    const secs = playedSeconds(v);
    if (secs >= WATCH_SECS) markWatched(url, secs);
  }, true);

  function onCardClick(e) {
    const card = e.target.closest('.card');
    if (!card) return;
    const act = e.target.closest('[data-fyp-act]');
    const item = lookup(card.dataset.url) || { url: card.dataset.url, creator: '' };
    if (act) {
      e.preventDefault();
      e.stopPropagation();
      if (act.dataset.fypAct === 'save') {
        if (window.fypSave) window.fypSave(item.url, toSnapshot(item));
      } else if (window.fypDiscardToggle) {
        window.fypDiscardToggle(item.url, toSnapshot(item));
      }
      return;
    }
    if (e.target.closest('a')) return;
    if (e.target.closest('.play')) {
      e.preventDefault();
      playFyp(card);
      return;
    }
    if (e.target.closest('video, iframe')) return;
    if (e.target.closest('.body')) openDigestModal(item);
  }

  function onChipClick(e) {
    const chip = e.target.closest('[data-popup-url]');
    if (!chip) return;
    e.preventDefault();
    const url = chip.dataset.popupUrl;
    if (!safePost(url)) return;
    const known = lookup(url);
    openDigestModal(known || { url: url, creator: chip.dataset.popupCreator || '' });
  }

  const fypGrid = $id('fyp-grid');
  const discGrid = $id('fyp-discarded-grid');
  const savedRefGrid = $id('fyp-ref-saved-grid');
  const inspRefGrid = $id('fyp-ref-insp-grid');
  if (fypGrid) fypGrid.addEventListener('click', onCardClick);
  if (discGrid) discGrid.addEventListener('click', onCardClick);
  if (savedRefGrid) savedRefGrid.addEventListener('click', onCardClick);
  if (inspRefGrid) inspRefGrid.addEventListener('click', onCardClick);
  const hookView = $id('v-hooks');
  const audioView = $id('sec-fyp-audio');
  if (hookView) hookView.addEventListener('click', onChipClick);
  if (audioView) audioView.addEventListener('click', onChipClick);

  const modal = $id('modal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      const act = e.target.closest('[data-fyp-act]');
      if (!act || !modal.dataset.url) return;
      e.preventDefault();
      const url = modal.dataset.url;
      const item = lookup(url) || { url: url };
      if (act.dataset.fypAct === 'save') {
        if (window.fypSave) window.fypSave(url, toSnapshot(item));
      } else if (window.fypDiscardToggle) {
        window.fypDiscardToggle(url, toSnapshot(item));
      }
      paintModalActions(url);
    });
  }

  document.querySelectorAll('.navbtn').forEach((b) => {
    b.addEventListener('click', () => {
      const v = b.dataset.view;
      if (b.classList.contains('nav-retired')) return;
      if (v === 'fyp' || v === 'hooks' || v === 'audio') renderFypViews();
    });
  });

  function indexItems(list) {
    (list || []).forEach((item) => {
      if (!item || !safePost(item.url)) return;
      byUrl[item.url] = item;
      const code = typeof igCode === 'function' ? igCode(item.url) : '';
      if (code) byUrl['code:' + code] = item;
    });
  }

  function rememberAspect(code, w, h) {
    if (!code || !w || !h) return;
    aspects[code] = { w: Number(w), h: Number(h) };
  }

  Promise.all([
    fetch('fyp/shortlist.json', { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error('shortlist ' + r.status); return r.json(); }),
    fetch('fyp/hooks.json', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch('fyp/audio.json', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch('fyp/embeds.json', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch('fyp/manifest.json', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).catch(() => null)
  ]).then(([doc, hooks, audio, embeds, manifest]) => {
    const root = doc && typeof doc === 'object' ? doc : {};
    shortlist = Array.isArray(root.shortlist) ? root.shortlist.filter((x) => x && typeof x === 'object') : [];
    const ref = root.reference && typeof root.reference === 'object' ? root.reference : {};
    refSaved = Array.isArray(ref.saved) ? ref.saved.filter((x) => x && typeof x === 'object') : [];
    refInsp = Array.isArray(ref.inspiration) ? ref.inspiration.filter((x) => x && typeof x === 'object') : [];
    indexItems(shortlist);
    indexItems(ref.saved);
    indexItems(ref.inspiration);
    hooksDoc = hooks;
    audioDoc = audio;
    // Examples that are not already in the shortlist still open with a creator,
    // the hook line, or the audio label.
    (function indexScanPosts(doc, kind) {
      const buckets = weekMap(doc);
      Object.keys(buckets).forEach((week) => {
        const rows = kind === 'audio' ? tracksOf(buckets[week]) : ((buckets[week] && buckets[week].consolidated) || []);
        rows.forEach((row) => {
          (row.posts || []).forEach((p) => {
            if (!p || byUrl[p.url]) return;
            byUrl[p.url] = {
              url: p.url,
              creator: p.creator || '',
              week: p.week || week,
              reason: kind === 'hooks' ? (row.hook || '') : '',
              videoText: p.raw_text || '',
              audio: p.ig_label || (kind === 'audio' ? ((row.artist ? row.artist + ' — ' : '') + (row.title || '')) : '')
            };
          });
        });
      });
    })(hooks, 'hooks');
    (function indexScanPosts(doc, kind) {
      const buckets = weekMap(doc);
      Object.keys(buckets).forEach((week) => {
        const rows = kind === 'audio' ? tracksOf(buckets[week]) : [];
        rows.forEach((row) => {
          (row.posts || []).forEach((p) => {
            if (!p || byUrl[p.url]) return;
            byUrl[p.url] = {
              url: p.url,
              creator: p.creator || '',
              week: p.week || week,
              audio: p.ig_label || ((row.artist ? row.artist + ' — ' : '') + (row.title || ''))
            };
          });
        });
      });
    })(audio, 'audio');
    const posts = embeds && embeds.posts;
    if (posts && typeof posts === 'object') {
      Object.keys(posts).forEach((code) => {
        const p = posts[code] || {};
        embedByCode[code] = p;
        const aspect = Number(p.aspect) || Number(p.crop && p.crop.card_aspect) || 0;
        if (aspect > 0) rememberAspect(code, Math.round(aspect * 1000), 1000);
        rememberThumb(code, p.thumb);
      });
    }
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
      Object.keys(manifest).forEach((code) => {
        const m = manifest[code] || {};
        if (m.width && m.height) rememberAspect(code, m.width, m.height);
        rememberThumb(code, m.thumb);
      });
    }
    const sub = $id('fyp-sub');
    if (sub) {
      sub.textContent = 'Newest posts from the @cinetravel.digest training account. This batch is the Dec 7–13 week. Save keeps a personal bookmark. Discard moves a post off this list. A video played for 3 seconds is marked Watched.';
    }
    ready = true;
    renderFypViews();
  }).catch((err) => {
    const grid = $id('fyp-grid');
    if (grid) grid.innerHTML = '<div class="empty">The shortlist did not load. ' + esc(err && err.message ? err.message : '') + '</div>';
  });

  window.playFyp = playFyp;
  window.openDigestModal = openDigestModal;
  window.renderFypViews = renderFypViews;
  window.fypBadgeHtml = fypBadgeHtml;
  window.fypTrackUrl = fypTrackUrl;
  window.fypToSnapshot = toSnapshot;
  window.fypPostByUrl = lookup;
  window.fypMergeHooks = mergeHooks;
  window.fypMergeAudio = mergeAudio;
})();

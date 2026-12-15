(function () {
  'use strict';
  var S = window.Sandbox;
  var MAX_SELECTIONS = 12;
  var state = {
    me: null,
    matches: [],
    selected: new Map(),
    requests: [],
    busy: false,
    relatedTo: null,
    profile: null,
    engine: null,
    matchSequence: 0,
    liveMatchTimer: null,
    creativeMounted: false,
    tokens: { trade: [], offering: [], value: [] },
    combobox: {},
  };
  var FIELDS = {
    trade: { input: 'industry', list: 'trade-suggestions', tokens: 'trade-tokens', max: 1 },
    offering: { input: 'offerings', list: 'offering-suggestions', tokens: 'offering-tokens', max: 8 },
    value: { input: 'values', list: 'value-suggestions', tokens: 'value-tokens', max: 8 },
  };

  function el(id) { return document.getElementById(id); }
  function message(text, kind) {
    var node = el('sa-message');
    node.textContent = text;
    node.className = 'sa-message' + (kind ? ' ' + kind : '');
    node.hidden = !text;
    if (text) node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function money(cents) {
    if (cents === null || cents === undefined) return 'Not quoted';
    return '$' + (Number(cents) / 100).toLocaleString(undefined, { minimumFractionDigits: 2 }) + ' / month';
  }
  function switchView(name) {
    document.body.classList.toggle('sa-subview', name !== 'discover');
    document.querySelectorAll('.sa-view').forEach(function (view) { view.hidden = view.id !== 'view-' + name; });
    document.querySelectorAll('[data-view]').forEach(function (button) {
      var active = button.getAttribute('data-view') === name;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (name === 'requests') loadRequests().catch(function (err) { message(err.message, 'error'); });
    if (name === 'creatives' && !state.creativeMounted && window.AccountCreativeStudio) {
      state.creativeMounted = true;
      window.AccountCreativeStudio.mount(state.me).catch(function (err) {
        state.creativeMounted = false;
        el('request-forms').innerHTML = '<div class="sb-state error">' + S.esc(err.message) + '</div>';
      });
    }
  }
  function tokenLabels(kind, includeDraft) {
    var labels = state.tokens[kind].map(function (token) { return token.label; });
    if (includeDraft) {
      var draft = el(FIELDS[kind].input).value.trim();
      if (draft) labels = labels.concat(draft.split(',').map(function (item) { return item.trim(); }).filter(Boolean));
    }
    return labels.filter(function (label, index) {
      return labels.findIndex(function (other) { return other.toLowerCase() === label.toLowerCase(); }) === index;
    });
  }
  function businessInput() {
    var trade = state.tokens.trade[0];
    var offerings = tokenLabels('offering', true);
    var values = tokenLabels('value', true);
    return {
      businessName: el('business-name').value.trim(),
      websiteUrl: el('website-url').value.trim(),
      domain: el('website-url').value.trim(),
      industry: trade ? (trade.industry || trade.label) : el('industry').value.trim(),
      offerings: offerings,
      values: values,
      keywords: [],
      brief: el('brief').value.trim(),
      relatedTo: state.relatedTo || '',
    };
  }
  function queryString(input) {
    var params = new URLSearchParams();
    ['businessName', 'domain', 'industry', 'brief', 'relatedTo'].forEach(function (key) {
      if (input[key]) params.set(key, input[key]);
    });
    ['offerings', 'values'].forEach(function (key) {
      if (input[key].length) params.set(key, input[key].join(','));
    });
    return params.toString();
  }

  function loadingMarkup() {
    var card = '<div class="sa-loading" aria-label="Analyzing temple patterns">' +
      '<div class="sa-loading-line"></div><div class="sa-loading-line"></div><div class="sa-loading-line"></div></div>';
    return card + card + card;
  }
  function setAnalysisStatus(text, active) {
    var status = el('analysis-status');
    status.classList.toggle('active', Boolean(active));
    status.innerHTML = '<span></span>' + S.esc(text);
  }
  async function findMatches(event) {
    if (event) event.preventDefault();
    var input = businessInput();
    if (!input.businessName && !input.websiteUrl && !input.industry && !input.brief && !input.offerings.length && !input.values.length && !input.relatedTo) {
      message('Add your business, trade, offering, or a value so the pattern engine has something to work with.', 'error');
      el('industry').focus();
      return;
    }
    var sequence = ++state.matchSequence;
    var button = el('match-submit');
    button.disabled = true;
    button.querySelector('span').textContent = 'Tracing the pattern graph…';
    setAnalysisStatus('Analysis in progress', false);
    message('');
    el('match-results').setAttribute('aria-busy', 'true');
    el('match-results').innerHTML = loadingMarkup();
    try {
      var data = await S.api('/api/account/sponsorship/matches/?' + queryString(input));
      if (sequence !== state.matchSequence) return;
      state.matches = data.items || [];
      state.profile = data.profile || null;
      state.engine = data.engine || null;
      renderEngineProfile();
      renderPantheonFilter();
      el('results-toolbar').hidden = false;
      renderResults();
      setAnalysisStatus('Live canonical analysis', true);
    } catch (err) {
      if (sequence !== state.matchSequence) return;
      el('match-results').innerHTML = '<div class="sa-empty">' + S.esc(err.message) + '<br>Your brief is still here. Adjust it or run the analysis again.</div>';
      setAnalysisStatus('Analysis needs attention', false);
      message(err.message, 'error');
    } finally {
      if (sequence === state.matchSequence) {
        button.disabled = false;
        button.querySelector('span').textContent = 'Run resonance analysis';
        el('match-results').setAttribute('aria-busy', 'false');
      }
    }
  }
  function scheduleLiveMatch() {
    if (el('results-toolbar').hidden) return;
    clearTimeout(state.liveMatchTimer);
    state.liveMatchTimer = setTimeout(function () { findMatches(); }, 450);
  }
  function renderEngineProfile() {
    if (state.engine) {
      el('engine-temple-count').textContent = S.fmtNumber(state.engine.flagshipCount);
      el('engine-industry-count').textContent = S.fmtNumber(state.engine.industryCount);
      el('engine-alias-count').textContent = S.fmtNumber(state.engine.aliasCount);
    }
    var profile = state.profile || { industries: [], values: [], offerings: [] };
    var chips = (profile.industries || []).map(function (industry) {
      return '<span class="sa-profile-chip">' + S.esc(industry.name) + '<small>' + S.esc((industry.matchedBy || []).join(', ')) + '</small></span>';
    });
    (profile.values || []).slice(0, 4).forEach(function (value) {
      chips.push('<span class="sa-profile-chip">Value · ' + S.esc(value) + '</span>');
    });
    if (!chips.length && profile.offerings && profile.offerings.length) {
      chips.push('<span class="sa-profile-chip">Exploring ' + S.esc(profile.offerings.join(', ')) + '</span>');
    }
    el('match-profile').innerHTML = chips.join('') || '<span class="sa-profile-chip">Archetypal exploration</span>';
    el('match-context').hidden = false;
    el('clear-expansion').hidden = !state.relatedTo;
    el('context-eyebrow').textContent = state.relatedTo
      ? 'Expansion mode · shared pattern energy prioritized'
      : 'Engine interpretation · canonical signals detected';
  }
  function renderPantheonFilter() {
    var select = el('pantheon-filter');
    var current = select.value;
    var pantheons = [...new Set(state.matches.map(function (item) { return item.pantheon; }).filter(Boolean))].sort();
    select.innerHTML = '<option value="">All traditions</option>' + pantheons.map(function (name) {
      return '<option value="' + S.esc(name) + '">' + S.esc(name) + '</option>';
    }).join('');
    select.value = current;
  }
  function filteredMatches() {
    var text = el('result-filter').value.trim().toLowerCase();
    var pantheon = el('pantheon-filter').value;
    var availability = el('availability-filter').value;
    var sort = el('sort-filter').value;
    var items = state.matches.filter(function (item) {
      var seatText = (item.patternSeats || []).map(function (seat) { return seat.name; }).join(' ');
      if (text && !(item.name + ' ' + item.templeId + ' ' + item.pantheon + ' ' + seatText).toLowerCase().includes(text)) return false;
      if (pantheon && item.pantheon !== pantheon) return false;
      if (availability === 'available' && !item.availableCount) return false;
      return true;
    });
    items.sort(function (a, b) {
      if (sort === 'availability') return b.availableCount - a.availableCount || b.score - a.score;
      if (sort === 'name') return a.name.localeCompare(b.name);
      return b.score - a.score || a.templeId.localeCompare(b.templeId);
    });
    return items;
  }
  function slotOptions(item, selectedSlot) {
    if (!item.slots.length) return '<option value="">No frames currently open</option>';
    return item.slots.map(function (slot) {
      var premier = Number(slot.sortOrder) === 1 ? ' · Premier' : '';
      return '<option value="' + slot.id + '"' + (Number(selectedSlot) === slot.id ? ' selected' : '') + '>' + S.esc(slot.name) + ' · ' + slot.width + '×' + slot.height + (slot.isBundle ? ' · takeover' : premier) + '</option>';
    }).join('');
  }
  function evidenceMarkup(item) {
    var evidence = item.signals && item.signals.length ? item.signals : (item.reasons || []).map(function (reason) {
      return { label: reason.lead, detail: reason.why };
    });
    if (!evidence.length) return '';
    return '<details class="sa-evidence"><summary>Why this matches · ' + evidence.length + ' signal' + (evidence.length === 1 ? '' : 's') + '</summary><ul class="sa-evidence-list">' + evidence.slice(0, 6).map(function (signal) {
      return '<li><strong>' + S.esc(signal.label) + '</strong>' + S.esc(signal.detail || '') + (signal.why ? '<small>' + S.esc(signal.why) + '</small>' : '') + '</li>';
    }).join('') + '</ul></details>';
  }
  function templeCard(item, index) {
    var selected = state.selected.get(item.templeId);
    var reason = item.reasons[0] || { lead: 'A shared archetypal language.', why: item.tagline || item.meaning };
    var slotId = selected ? selected.slotId : item.slots[0] && item.slots[0].id;
    var fit = Number(item.fitScore || Math.min(99, item.score || 1));
    var sharedCount = (item.sharedPatterns || []).length;
    return '<article class="sa-temple-card' + (selected ? ' selected' : '') + '" data-temple-card="' + S.esc(item.templeId) + '" style="animation-delay:' + Math.min(index * 30, 180) + 'ms">' +
      '<div class="sa-temple-top"><div class="sa-temple-monogram" aria-hidden="true">' + S.esc(item.name.charAt(0)) + '</div><div><h3 class="sa-temple-name">' + S.esc(item.name) + '</h3><p class="sa-temple-meta">' + S.esc(item.pantheon) + (item.domain ? ' · ' + S.esc(item.domain) : '') + '</p></div><div class="sa-score" style="--score:' + fit + '" title="' + S.esc(state.engine && state.engine.scoreLabel || 'Canonical evidence index') + '"><span>' + fit + '<small>fit index</small></span></div></div>' +
      '<div class="sa-temple-tags"><span class="sa-tag">' + S.esc(item.matchLabel || item.strength) + '</span>' + (item.existingPatron ? '<span class="sa-tag seed">Existing temple</span>' : '') + (sharedCount ? '<span class="sa-tag shared">' + sharedCount + ' shared patterns</span>' : '') + '<span class="sa-tag">' + item.availableCount + ' open</span></div>' +
      '<p class="sa-reason"><strong>' + S.esc(reason.lead) + '</strong>' + S.esc(reason.why) + '</p>' + evidenceMarkup(item) +
      '<div class="sa-temple-actions"><select class="sa-slot-select" data-slot-for="' + S.esc(item.templeId) + '" aria-label="Frame at ' + S.esc(item.name) + '">' + slotOptions(item, slotId) + '</select>' +
      '<button type="button" class="sa-select-button" data-select-temple="' + S.esc(item.templeId) + '" ' + (!item.slots.length || selected ? 'disabled' : '') + '>' + (selected ? 'Selected ✓' : item.slots.length ? '+ Add frame' : 'Unavailable') + '</button>' +
      '<button type="button" class="sa-expand-button" data-expand-temple="' + S.esc(item.templeId) + '">Use ' + S.esc(item.name) + ' as a resonance anchor →</button></div></article>';
  }
  function renderResults() {
    var items = filteredMatches();
    el('results-count').textContent = items.length + ' temple' + (items.length === 1 ? '' : 's') + (state.relatedTo ? ' in expansion mode' : '');
    el('results-caption').textContent = state.engine ? state.engine.scoreLabel : 'Ranked by canonical evidence';
    el('match-results').innerHTML = items.length ? items.map(templeCard).join('') : '<div class="sa-empty">No temples match these filters. Try another tradition or include unavailable frames.</div>';
    document.querySelectorAll('[data-select-temple]').forEach(function (button) {
      button.addEventListener('click', function () { selectTemple(button.getAttribute('data-select-temple')); });
    });
    document.querySelectorAll('[data-expand-temple]').forEach(function (button) {
      button.addEventListener('click', function () { expandFromTemple(button.getAttribute('data-expand-temple')); });
    });
    document.querySelectorAll('[data-slot-for]').forEach(function (select) {
      select.addEventListener('change', function () {
        var item = state.selected.get(select.getAttribute('data-slot-for'));
        if (item) { item.slotId = Number(select.value); item.file = null; item.preview = null; renderComposer(); }
      });
    });
  }
  function selectedSlot(selection) {
    return selection.item.slots.find(function (slot) { return slot.id === Number(selection.slotId); }) || selection.item.slots[0];
  }
  function selectTemple(templeId) {
    if (state.selected.size >= MAX_SELECTIONS) { message('A single constellation can contain up to twelve frames. Submit it, then compose another.', 'error'); return; }
    var item = state.matches.find(function (match) { return match.templeId === templeId; });
    if (!item || !item.slots.length) return;
    var preferred = item.slots.find(function (slot) { return Number(slot.sortOrder) === Number(item.preferredSlotOrder); }) || item.slots[0];
    state.selected.set(templeId, { item: item, slotId: preferred.id, file: null, preview: null, heading: '', subtitle: '' });
    renderResults();
    renderComposer();
  }
  function removeTemple(templeId) {
    state.selected.delete(templeId);
    renderResults();
    renderComposer();
  }
  function expandFromTemple(templeId) {
    state.relatedTo = templeId;
    switchView('discover');
    findMatches();
    el('match-context').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function selectionMarkup(selection, templeId) {
    var slot = selectedSlot(selection);
    var preview = selection.preview
      ? '<img src="' + S.esc(selection.preview) + '" alt="Creative preview for ' + S.esc(selection.item.name) + '"><button class="sa-preview-remove" type="button" data-clear-file="' + S.esc(templeId) + '">Remove image</button>'
      : '<span class="sa-preview-empty"><strong>' + slot.width + ' × ' + slot.height + '</strong>Your creative preview</span>';
    return '<section class="sa-selection-item" data-selection="' + S.esc(templeId) + '">' +
      '<div class="sa-selection-head"><strong>' + S.esc(selection.item.name) + '</strong><button class="sa-remove" type="button" data-remove="' + S.esc(templeId) + '">Remove</button></div>' +
      '<span class="sa-frame-label">' + S.esc(slot.name) + ' · ' + slot.width + '×' + slot.height + '</span>' +
      '<div class="sa-creative-preview">' + preview + '</div><label class="sa-file-label">' + (selection.file ? 'Replace · ' + S.esc(selection.file.name) : 'Choose a distinct image') + '<input type="file" accept="image/png,image/jpeg,image/webp" data-file-for="' + S.esc(templeId) + '" aria-label="Creative for ' + S.esc(selection.item.name) + '"></label>' +
      '<div class="sa-copy-fields"><input maxlength="80" data-heading-for="' + S.esc(templeId) + '" value="' + S.esc(selection.heading) + '" placeholder="Frame headline (optional)" aria-label="Headline for ' + S.esc(selection.item.name) + '"><input maxlength="140" data-subtitle-for="' + S.esc(templeId) + '" value="' + S.esc(selection.subtitle) + '" placeholder="Supporting line (optional)" aria-label="Supporting line for ' + S.esc(selection.item.name) + '"></div>' +
      '<span class="sa-upload-state" data-upload-for="' + S.esc(templeId) + '"></span></section>';
  }
  function renderComposer() {
    el('selection-count').textContent = state.selected.size + ' / ' + MAX_SELECTIONS;
    el('composer-meter-fill').style.width = (state.selected.size / MAX_SELECTIONS * 100) + '%';
    el('selection-empty').hidden = state.selected.size > 0;
    el('campaign-controls').hidden = state.selected.size === 0;
    el('campaign-frame-count').textContent = state.selected.size;
    el('selection-list').innerHTML = [...state.selected.entries()].map(function (entry) { return selectionMarkup(entry[1], entry[0]); }).join('');
    document.querySelectorAll('[data-remove]').forEach(function (button) {
      button.addEventListener('click', function () { removeTemple(button.getAttribute('data-remove')); });
    });
    document.querySelectorAll('[data-file-for]').forEach(function (input) {
      input.addEventListener('change', function () { readCreative(input.getAttribute('data-file-for'), input.files[0]); });
    });
    document.querySelectorAll('[data-clear-file]').forEach(function (button) {
      button.addEventListener('click', function () {
        var selection = state.selected.get(button.getAttribute('data-clear-file'));
        if (selection) { selection.file = null; selection.preview = null; renderComposer(); }
      });
    });
    document.querySelectorAll('[data-heading-for]').forEach(function (input) {
      input.addEventListener('input', function () { state.selected.get(input.getAttribute('data-heading-for')).heading = input.value; });
    });
    document.querySelectorAll('[data-subtitle-for]').forEach(function (input) {
      input.addEventListener('input', function () { state.selected.get(input.getAttribute('data-subtitle-for')).subtitle = input.value; });
    });
  }
  function readCreative(templeId, file) {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) { message('Choose a PNG, JPEG, or WebP creative.', 'error'); renderComposer(); return; }
    if (file.size > 2 * 1024 * 1024) { message('Keep each creative under 2 MB. Larger artwork can be optimized and selected again.', 'error'); renderComposer(); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var selection = state.selected.get(templeId);
      if (!selection) return;
      selection.file = file;
      selection.preview = String(reader.result);
      renderComposer();
    };
    reader.onerror = function () { message('The image could not be read. Please choose it again.', 'error'); };
    reader.readAsDataURL(file);
  }
  async function submitRequest(event) {
    event.preventDefault();
    if (state.busy || !state.selected.size) return;
    if (!el('request-confirm').checked) { message('Confirm that the constellation is ready for editorial review.', 'error'); return; }
    var business = businessInput();
    if (business.businessName.length < 2) { message('Add your business or trading name before submitting.', 'error'); el('business-name').focus(); switchView('discover'); return; }
    state.busy = true;
    var button = el('request-submit');
    button.disabled = true;
    message('');
    try {
      var payload = Object.assign({}, business, {
        pricingPreference: document.querySelector('input[name="pricing"]:checked').value,
        items: [...state.selected.values()].map(function (selection) {
          return {
            templeId: selection.item.templeId,
            slotId: Number(selection.slotId),
            matchScore: Number(selection.item.fitScore || selection.item.score || 0),
            rationale: selection.item.reasons,
            customHeading: selection.heading,
            customSubtitle: selection.subtitle,
          };
        }),
      });
      button.textContent = 'Creating your decision ledger…';
      var created = await S.api('/api/account/sponsorship/requests/', { method: 'POST', body: payload });
      var byTemple = new Map(created.request.items.map(function (item) { return [item.templeId, item]; }));
      var entries = [...state.selected.entries()].filter(function (entry) { return entry[1].preview; });
      for (var i = 0; i < entries.length; i++) {
        var templeId = entries[i][0];
        var selection = entries[i][1];
        button.textContent = 'Uploading creative ' + (i + 1) + ' of ' + entries.length + '…';
        var uploadState = document.querySelector('[data-upload-for="' + templeId + '"]');
        if (uploadState) uploadState.textContent = 'Uploading securely…';
        await S.api('/api/account/sponsorship/requests/' + encodeURIComponent(created.request.id) + '/items/' + encodeURIComponent(byTemple.get(templeId).id) + '/creative/', {
          method: 'POST',
          body: { image: selection.preview, filename: selection.file.name },
        });
      }
      state.selected.clear();
      el('request-confirm').checked = false;
      renderComposer();
      renderResults();
      await loadRequests();
      switchView('requests');
      message(created.request.publicId + ' is in the admin decision queue. ' + created.request.items.length + ' temple selection' + (created.request.items.length === 1 ? '' : 's') + ' submitted with no payment taken.', 'success');
    } catch (err) {
      message(err.message + ' If the request was created before an upload failed, open Requests to review its current state before submitting again.', 'error');
      await loadRequests().catch(function () {});
    } finally {
      state.busy = false;
      button.disabled = false;
      button.innerHTML = 'Submit constellation for review <span>→</span>';
    }
  }
  function requestItemMarkup(item) {
    return '<div class="sa-request-item">' + (item.creativePath ? '<img src="' + S.esc(item.creativePath) + '" alt="Creative for ' + S.esc(item.templeId) + '">' : '<span></span>') + '<div><strong>' + S.esc(item.templeId) + '</strong><small>' + S.esc(item.slotName || 'Temple frame') + (item.bookingId ? ' · Booking #' + item.bookingId : '') + '</small></div>' + S.statusBadge(item.status) + '</div>';
  }
  function requestMarkup(request) {
    var terms = request.terms || {};
    var evidence = terms.trafficEvidence || [];
    return '<article class="sa-request-card"><div class="sa-request-head"><div><span class="sa-request-id">' + S.esc(request.publicId) + ' · ' + S.esc(S.fmtDate(request.createdAt)) + '</span><h3>' + S.esc(request.businessName) + '</h3></div>' + S.statusBadge(request.status) + '</div>' +
      '<div class="sa-request-body"><div class="sa-request-items">' + request.items.map(requestItemMarkup).join('') + '</div><aside class="sa-terms"><h4>' + (terms.model === 'quoted' ? 'Admin-quoted terms' : 'Complimentary founding terms') + '</h4>' +
      '<p><strong>' + (terms.model === 'quoted' ? S.esc(money(terms.monthlyPriceCents)) : '$0 · no automatic billing') + '</strong></p>' +
      (terms.setupFeeCents ? '<p>Setup: $' + (terms.setupFeeCents / 100).toFixed(2) + '</p>' : '') + '<p>Term: ' + S.esc(terms.termMonths || 12) + ' month' + (terms.termMonths === 1 ? '' : 's') + '</p>' +
      (terms.note ? '<p>' + S.esc(terms.note) + '</p>' : '') + (request.status === 'awaiting_payment' ? '<button type="button" class="sa-primary sa-pay-button" data-pay-request="' + S.esc(request.id) + '">Complete secure payment →</button><p class="sa-pay-note">Opens Stripe securely. If the emailed link expired, a fresh checkout session is created.</p>' : '') +
      (evidence.length ? '<p>Traffic review: ' + evidence.map(function (item) { return S.esc(item.templeId) + ' ' + S.esc(S.fmtNumber(item.humanViews)) + ' human views'; }).join(' · ') + '</p>' : '') +
      (request.reviewerNote ? '<p>Reviewer: ' + S.esc(request.reviewerNote) + '</p>' : '') + '</aside></div></article>';
  }
  async function loadRequests() {
    var data = await S.api('/api/account/sponsorship/requests/');
    state.requests = data.items || [];
    var active = state.requests.filter(function (request) { return ['pending', 'partially_approved'].includes(request.status); }).length;
    el('request-tab-count').textContent = active + ' in review';
    el('requests-list').innerHTML = state.requests.length ? state.requests.map(requestMarkup).join('') : '<div class="sa-empty">No requests yet. Discover your first constellation and every decision will be recorded here.</div>';
  }
  async function startCheckout(requestId, button) {
    button.disabled = true;
    button.textContent = 'Opening secure checkout…';
    try {
      var data = await S.api('/api/account/sponsorship/requests/' + encodeURIComponent(requestId) + '/checkout/', { method: 'POST', body: {} });
      window.location.href = data.stripeUrl;
    } catch (err) {
      message(err.message, 'error');
      button.disabled = false;
      button.textContent = 'Complete secure payment →';
    }
  }
  function renderPlacements() {
    var resources = state.me.resources || {};
    var bookings = resources.bookings || [];
    el('placement-tab-count').textContent = bookings.length + ' held';
    el('expand-campaign').hidden = bookings.length === 0;
    el('placements-list').innerHTML = bookings.length ? bookings.map(function (booking) {
      return '<article class="sa-placement-card">' + S.statusBadge(booking.status) + '<h3>' + S.esc(booking.siteSlug) + '</h3><p>' + S.esc(booking.slotName) + ' · ' + S.esc(booking.companyName || 'Your placement') + '</p>' +
        '<div class="sa-placement-actions"><button type="button" data-open-creatives="' + S.esc(booking.id) + '">Manage creative</button>' + (booking.dashboardToken ? '<a href="/' + S.esc(booking.siteSlug) + '/dashboard/?token=' + encodeURIComponent(booking.dashboardToken) + '">Analytics</a>' : '') + '<a href="/' + S.esc(booking.siteSlug) + '/">View temple</a>' + '<button type="button" class="sa-placement-expand" data-placement-expand="' + S.esc(booking.siteSlug) + '">Find temples with shared pattern energy →</button></div></article>';
    }).join('') : '<div class="sa-empty">Your approved and in-progress placements will gather here. Start with Discover to find the right temples.</div>';
    document.querySelectorAll('[data-open-creatives]').forEach(function (button) {
      button.addEventListener('click', function () { switchView('creatives'); });
    });
    document.querySelectorAll('[data-placement-expand]').forEach(function (button) {
      button.addEventListener('click', function () { expandFromTemple(button.getAttribute('data-placement-expand')); });
    });
  }

  function closeSuggestions(kind) {
    var field = FIELDS[kind];
    var input = el(field.input);
    var list = el(field.list);
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    if (state.combobox[kind]) state.combobox[kind].active = -1;
  }
  function renderTokens(kind) {
    var field = FIELDS[kind];
    el(field.tokens).innerHTML = state.tokens[kind].map(function (token, index) {
      return '<span class="sa-token"><span>' + S.esc(token.label) + '</span><button type="button" data-remove-token="' + kind + ':' + index + '" aria-label="Remove ' + S.esc(token.label) + '">×</button></span>';
    }).join('');
    document.querySelectorAll('[data-remove-token]').forEach(function (button) {
      button.addEventListener('click', function () {
        var parts = button.getAttribute('data-remove-token').split(':');
        state.tokens[parts[0]].splice(Number(parts[1]), 1);
        renderTokens(parts[0]);
        el(FIELDS[parts[0]].input).focus();
        scheduleLiveMatch();
      });
    });
  }
  function addToken(kind, suggestion) {
    var input = el(FIELDS[kind].input);
    var label = String(suggestion.label || suggestion.value || '').trim().slice(0, 80);
    if (!label) return;
    var token = {
      label: label,
      value: suggestion.value || label,
      industry: suggestion.industry || null,
      industryName: suggestion.industryName || '',
    };
    var duplicate = state.tokens[kind].some(function (item) { return item.label.toLowerCase() === label.toLowerCase(); });
    if (!duplicate) {
      if (kind === 'trade') state.tokens[kind] = [token];
      else if (state.tokens[kind].length < FIELDS[kind].max) state.tokens[kind].push(token);
    }
    input.value = '';
    closeSuggestions(kind);
    renderTokens(kind);
    input.focus();
    scheduleLiveMatch();
  }
  function suggestionMarkup(kind, item, index, active) {
    var caption = item.industryName || item.description;
    var temples = (item.temples || []).slice(0, 3).map(function (temple) { return temple.name; }).join(' · ');
    return '<button type="button" class="sa-suggestion' + (active ? ' active' : '') + '" id="' + kind + '-option-' + index + '" role="option" aria-selected="' + (active ? 'true' : 'false') + '" data-suggestion-kind="' + kind + '" data-suggestion-index="' + index + '"><span class="sa-suggestion-top"><strong>' + S.esc(item.label) + '</strong><span class="sa-suggestion-kind">' + (item.canonical ? 'Industry' : kind) + '</span></span><small>' + S.esc(caption) + '</small>' + (temples ? '<span class="sa-suggestion-temples">' + S.esc(temples) + '</span>' : '') + '</button>';
  }
  function setActiveSuggestion(kind, index) {
    var box = state.combobox[kind];
    if (!box.items.length) return;
    box.active = (index + box.items.length) % box.items.length;
    var list = el(FIELDS[kind].list);
    list.querySelectorAll('[data-suggestion-index]').forEach(function (node) {
      var active = Number(node.getAttribute('data-suggestion-index')) === box.active;
      node.classList.toggle('active', active);
      node.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    var activeId = kind + '-option-' + box.active;
    el(FIELDS[kind].input).setAttribute('aria-activedescendant', activeId);
    var activeNode = el(activeId);
    if (activeNode) activeNode.scrollIntoView({ block: 'nearest' });
  }
  function bindSuggestionActions(kind) {
    var list = el(FIELDS[kind].list);
    list.querySelectorAll('[data-suggestion-index]').forEach(function (button) {
      button.addEventListener('mousedown', function (event) { event.preventDefault(); });
      button.addEventListener('click', function () {
        var box = state.combobox[kind];
        addToken(kind, box.items[Number(button.getAttribute('data-suggestion-index'))]);
      });
    });
    var custom = list.querySelector('[data-custom-suggestion]');
    if (custom) {
      custom.addEventListener('mousedown', function (event) { event.preventDefault(); });
      custom.addEventListener('click', function () { addToken(kind, { label: custom.getAttribute('data-custom-suggestion') }); });
    }
  }
  async function loadSuggestions(kind, keyboard) {
    var field = FIELDS[kind];
    var box = state.combobox[kind];
    var query = el(field.input).value.trim();
    var sequence = ++box.sequence;
    var list = el(field.list);
    list.hidden = false;
    list.innerHTML = '<div class="sa-suggestion-empty">Reading the canonical vocabulary…</div>';
    el(field.input).setAttribute('aria-expanded', 'true');
    try {
      var data = await S.api('/api/account/sponsorship/suggestions/?kind=' + encodeURIComponent(kind) + '&q=' + encodeURIComponent(query));
      if (sequence !== box.sequence || document.activeElement !== el(field.input)) return;
      box.items = data.items || [];
      box.active = keyboard && box.items.length ? 0 : -1;
      var custom = query && !box.items.some(function (item) { return item.label.toLowerCase() === query.toLowerCase(); })
        ? '<button type="button" class="sa-suggestion" data-custom-suggestion="' + S.esc(query) + '"><span class="sa-suggestion-top"><strong>Use “' + S.esc(query) + '”</strong><span class="sa-suggestion-kind">Custom</span></span><small>Keep your own language; the engine will still trace it through the corpus.</small></button>'
        : '';
      list.innerHTML = (box.items.map(function (item, index) { return suggestionMarkup(kind, item, index, index === box.active); }).join('') + custom) || '<div class="sa-suggestion-empty">No close vocabulary match. Press Enter to use “' + S.esc(query) + '” as a custom term.</div>';
      bindSuggestionActions(kind);
      if (box.active >= 0) setActiveSuggestion(kind, box.active);
    } catch (err) {
      if (sequence !== box.sequence) return;
      list.innerHTML = '<div class="sa-suggestion-empty">Suggestions are unavailable right now. Press Enter to use your own term; matching will still work.</div>';
    }
  }
  function setupCombobox(kind) {
    var field = FIELDS[kind];
    var input = el(field.input);
    state.combobox[kind] = { items: [], active: -1, sequence: 0, timer: null };
    input.addEventListener('focus', function () {
      clearTimeout(state.combobox[kind].timer);
      loadSuggestions(kind, false);
    });
    input.addEventListener('input', function () {
      var box = state.combobox[kind];
      clearTimeout(box.timer);
      box.timer = setTimeout(function () { loadSuggestions(kind, false); }, 180);
    });
    input.addEventListener('keydown', function (event) {
      var box = state.combobox[kind];
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (el(field.list).hidden) loadSuggestions(kind, true);
        else if (box.items.length) setActiveSuggestion(kind, box.active + (event.key === 'ArrowDown' ? 1 : -1));
      } else if (event.key === 'Enter' && !el(field.list).hidden && box.active >= 0 && box.items[box.active]) {
        event.preventDefault();
        addToken(kind, box.items[box.active]);
      } else if (event.key === 'Enter' && input.value.trim()) {
        event.preventDefault();
        addToken(kind, { label: input.value.trim() });
      } else if (event.key === 'Escape') {
        closeSuggestions(kind);
      } else if (event.key === 'Backspace' && !input.value && state.tokens[kind].length) {
        state.tokens[kind].pop();
        renderTokens(kind);
        scheduleLiveMatch();
      }
    });
    input.addEventListener('blur', function () {
      setTimeout(function () { closeSuggestions(kind); }, 140);
    });
  }
  function clearBrief() {
    ++state.matchSequence;
    ['business-name', 'website-url', 'industry', 'offerings', 'values', 'brief'].forEach(function (id) { el(id).value = ''; });
    Object.keys(FIELDS).forEach(function (kind) { state.tokens[kind] = []; renderTokens(kind); closeSuggestions(kind); });
    state.matches = [];
    state.profile = null;
    state.relatedTo = null;
    el('results-toolbar').hidden = true;
    el('match-context').hidden = true;
    el('match-results').innerHTML = '<div class="sa-welcome"><div class="sa-welcome-orbit" aria-hidden="true"><span>Ω</span></div><span class="sa-step">Your intelligence feed</span><h3>A clean brief.<br>A new constellation.</h3><p>Add a business, trade, offering, or value to begin another analysis.</p></div>';
    setAnalysisStatus('Awaiting brief', false);
    el('business-name').focus();
  }

  async function init() {
    var me = await S.requireAccount();
    if (!me) return;
    state.me = me;
    S.mountShell('sponsorship', me.account.email, me);
    Object.keys(FIELDS).forEach(function (kind) { setupCombobox(kind); renderTokens(kind); });
    var first = ((me.resources || {}).bookings || [])[0];
    if (first) {
      el('business-name').value = first.companyName || '';
      el('website-url').value = first.websiteUrl || '';
    }
    renderPlacements();
    await loadRequests();
    document.querySelectorAll('[data-view]').forEach(function (button) { button.addEventListener('click', function () { switchView(button.getAttribute('data-view')); }); });
    el('match-form').addEventListener('submit', findMatches);
    el('request-form').addEventListener('submit', submitRequest);
    el('result-filter').addEventListener('input', renderResults);
    el('pantheon-filter').addEventListener('change', renderResults);
    el('availability-filter').addEventListener('change', renderResults);
    el('sort-filter').addEventListener('change', renderResults);
    el('requests-refresh').addEventListener('click', function () { loadRequests().catch(function (err) { message(err.message, 'error'); }); });
    el('requests-list').addEventListener('click', function (event) {
      var button = event.target.closest('[data-pay-request]');
      if (button) startCheckout(button.getAttribute('data-pay-request'), button);
    });
    el('expand-campaign').addEventListener('click', function () {
      var booking = ((state.me.resources || {}).bookings || [])[0];
      if (booking) expandFromTemple(booking.siteSlug);
    });
    el('clear-expansion').addEventListener('click', function () { state.relatedTo = null; findMatches(); });
    el('clear-brief').addEventListener('click', clearBrief);
    document.addEventListener('click', function (event) {
      Object.keys(FIELDS).forEach(function (kind) {
        if (!event.target.closest('[data-token-field="' + kind + '"]')) closeSuggestions(kind);
      });
    });
    var requestedView = new URLSearchParams(window.location.search).get('view');
    if (['requests', 'placements', 'creatives'].includes(requestedView)) {
      switchView(requestedView);
    } else if (first && (el('business-name').value || el('website-url').value)) {
      await findMatches();
    }
  }

  init().catch(function (err) { message(err.message, 'error'); });
})();

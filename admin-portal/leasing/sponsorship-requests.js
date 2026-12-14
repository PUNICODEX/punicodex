(function () {
  'use strict';
  let requests = [];
  let loaded = false;
  let activeRequest = null;

  const esc = (value) => Portal.escapeHtml(value == null ? '' : value);
  const el = (id) => document.getElementById(id);

  async function load() {
    const status = el('sr-status').value;
    el('sr-list').innerHTML = '<div class="state-block">Loading sponsorship constellations…</div>';
    try {
      const data = await Portal.api(
        `/api/admin/portal/sponsorship-requests/?limit=100${status ? `&status=${encodeURIComponent(status)}` : ''}`
      );
      requests = data.items || [];
      render(data);
      loaded = true;
    } catch (err) {
      el('sr-list').innerHTML = `<div class="state-block error">${esc(err.message)}</div>`;
    }
  }

  function render(data) {
    const pending = requests.filter((request) =>
      ['pending', 'partially_approved'].includes(request.status)
    );
    const frames = requests.reduce((sum, request) => sum + request.items.length, 0);
    el('sr-stats').innerHTML = [
      [data.total, 'Requests'],
      [pending.length, 'Awaiting decision'],
      [frames, 'Temple selections'],
      [
        requests.filter((request) => request.status === 'awaiting_payment').length,
        'Awaiting payment',
      ],
    ]
      .map(
        ([value, label]) =>
          `<div class="stat-card"><div class="stat-card-value">${value}</div><div class="stat-card-label">${label}</div></div>`
      )
      .join('');
    el('sr-threshold').textContent =
      `Quote gate: ${Portal.fmtNumber(data.policy.trafficThreshold)} human views / temple / 30d`;
    el('sr-list').innerHTML = requests.length
      ? `<div class="sr-request-grid">${requests.map(requestCard).join('')}</div>`
      : '<div class="state-block">No sponsorship requests in this view.</div>';
    el('sr-list')
      .querySelectorAll('[data-request]')
      .forEach((card) => {
        card.addEventListener('click', () => openRequest(card.getAttribute('data-request')));
        card.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openRequest(card.getAttribute('data-request'));
          }
        });
      });
  }

  function requestCard(request) {
    const creatives = request.items.filter((item) => item.creativePath).length;
    return (
      '<article class="sr-request" tabindex="0" role="button" data-request="' +
      esc(request.id) +
      '">' +
      '<div class="sr-request-head"><div><span class="sr-request-id">' +
      esc(request.publicId) +
      '</span><h3>' +
      esc(request.businessName) +
      '</h3></div>' +
      Portal.statusBadge(request.status) +
      '</div>' +
      '<p class="sr-request-meta">' +
      esc(request.accountEmail || 'Account unavailable') +
      (request.industry ? ` · ${esc(request.industry)}` : '') +
      '</p>' +
      '<div class="sr-temple-list">' +
      request.items
        .map((item) => `<span class="sr-temple-chip">${esc(item.templeId)}</span>`)
        .join('') +
      '</div>' +
      '<div class="sr-request-foot"><span>' +
      request.items.length +
      ' frames · ' +
      creatives +
      ' creatives</span><span>' +
      esc(request.terms.model === 'quoted' ? 'Quoted terms' : 'Complimentary') +
      '</span></div></article>'
    );
  }

  function itemMarkup(item) {
    const pending = item.status === 'pending';
    return (
      '<label class="sr-item' +
      (pending ? '' : ' reviewed') +
      '">' +
      (pending
        ? `<input type="checkbox" name="sr-item" value="${esc(item.id)}" checked>`
        : '<span></span>') +
      (item.creativePath
        ? `<img src="${esc(item.creativePath)}" alt="Creative for ${esc(item.templeId)}">`
        : '<span></span>') +
      '<span><strong>' +
      esc(item.templeId) +
      '</strong><small>' +
      esc(item.slotName) +
      ' · ' +
      item.width +
      '×' +
      item.height +
      (item.customHeading ? `<br>“${esc(item.customHeading)}”` : '') +
      '</small></span>' +
      Portal.statusBadge(item.status) +
      '</label>'
    );
  }

  async function openRequest(id) {
    activeRequest = requests.find((request) => request.id === id);
    if (!activeRequest) return;
    const request = activeRequest;
    const quoted = request.terms.model === 'quoted';
    const overlay = Portal.openModal(
      '<div class="sr-detail"><div class="sr-detail-head"><div><span class="sr-request-id">' +
        esc(request.publicId) +
        '</span><h2>' +
        esc(request.businessName) +
        '</h2><div class="cell-sub">' +
        esc(request.accountEmail || '') +
        '</div></div>' +
        Portal.statusBadge(request.status) +
        '</div>' +
        '<div class="sr-detail-grid"><div class="sr-items">' +
        request.items.map(itemMarkup).join('') +
        '</div>' +
        '<form class="sr-terms" id="sr-terms-form"><h3>Commercial terms</h3><label>Model<select id="sr-model"><option value="complimentary"' +
        (!quoted ? ' selected' : '') +
        '>Complimentary founding placement</option><option value="quoted"' +
        (quoted ? ' selected' : '') +
        '>Quoted paid terms</option></select></label>' +
        '<div class="sr-quote-fields" id="sr-quote-fields"' +
        (!quoted ? ' hidden' : '') +
        '><label>Monthly USD<input id="sr-monthly" type="number" min="1" step="0.01" value="' +
        (request.terms.monthlyPriceCents ? request.terms.monthlyPriceCents / 100 : '') +
        '"></label><label>Setup USD<input id="sr-setup" type="number" min="0" step="0.01" value="' +
        (request.terms.setupFeeCents || 0) / 100 +
        '"></label></div>' +
        '<label>Term<select id="sr-term"><option value="12"' +
        (request.terms.termMonths === 12 ? ' selected' : '') +
        '>12 months</option><option value="1"' +
        (request.terms.termMonths === 1 ? ' selected' : '') +
        '>1 month</option></select></label>' +
        '<label id="sr-threshold-label"' +
        (!quoted ? ' hidden' : '') +
        '>Traffic threshold / 30d<input id="sr-threshold-input" type="number" min="1" value="' +
        esc(request.terms.trafficThreshold || 10000) +
        '"></label>' +
        '<label>Terms note<textarea class="sr-note" id="sr-terms-note" rows="3" maxlength="1000" placeholder="Scope, renewal, billing and any conditions">' +
        esc(request.terms.note) +
        '</textarea></label>' +
        '<div class="sr-evidence" id="sr-evidence"><span class="sr-loading">Reading actual temple traffic…</span></div>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="sr-save-terms">Save terms</button></form></div>' +
        '<label class="field">Decision note<textarea class="sr-note" id="sr-review-note" rows="2" maxlength="1000" placeholder="Recorded against every selected temple">' +
        esc(request.reviewerNote) +
        '</textarea></label>' +
        '<div class="sr-detail-actions"><button type="button" class="btn btn-danger" id="sr-reject">Reject selected</button><button type="button" class="btn btn-secondary" id="sr-close">Close</button><button type="button" class="btn btn-primary" id="sr-approve">Save terms &amp; approve selected</button></div></div>',
      'Sponsorship request'
    );
    overlay.querySelector('.portal-modal').classList.add('sr-modal');
    overlay.querySelector('#sr-close').addEventListener('click', Portal.closeModal);
    overlay.querySelector('#sr-model').addEventListener('change', (event) => {
      const show = event.target.value === 'quoted';
      overlay.querySelector('#sr-quote-fields').hidden = !show;
      overlay.querySelector('#sr-threshold-label').hidden = !show;
    });
    overlay
      .querySelector('#sr-threshold-input')
      .addEventListener('change', () => loadEvidence(overlay));
    overlay.querySelector('#sr-save-terms').addEventListener('click', async () => {
      await saveTerms(overlay);
      Portal.toast('Commercial terms saved', 'success');
    });
    overlay
      .querySelector('#sr-approve')
      .addEventListener('click', () => reviewSelected(overlay, 'approve'));
    overlay
      .querySelector('#sr-reject')
      .addEventListener('click', () => reviewSelected(overlay, 'reject'));
    loadEvidence(overlay);
  }

  async function loadEvidence(overlay) {
    const threshold = Number(overlay.querySelector('#sr-threshold-input').value) || 10000;
    try {
      const data = await Portal.api(
        `/api/admin/portal/sponsorship-requests/${encodeURIComponent(activeRequest.id)}/terms/?threshold=${threshold}`
      );
      const box = overlay.querySelector('#sr-evidence');
      box.innerHTML = data.items.length
        ? data.items
            .map(
              (item) =>
                `<div class="sr-evidence-row ${item.eligible ? 'eligible' : 'blocked'}"><span>${esc(item.templeId)}</span><strong>${Portal.fmtNumber(item.humanViews)} / ${Portal.fmtNumber(item.threshold)}</strong></div>`
            )
            .join('')
        : '<span class="sr-loading">No pending temples to assess.</span>';
    } catch (err) {
      overlay.querySelector('#sr-evidence').innerHTML =
        `<span class="sr-loading">Traffic unavailable: ${esc(err.message)}</span>`;
    }
  }

  function termsPayload(overlay) {
    return {
      model: overlay.querySelector('#sr-model').value,
      monthlyPriceCents: Math.round(Number(overlay.querySelector('#sr-monthly').value || 0) * 100),
      setupFeeCents: Math.round(Number(overlay.querySelector('#sr-setup').value || 0) * 100),
      termMonths: Number(overlay.querySelector('#sr-term').value),
      trafficThreshold: Number(overlay.querySelector('#sr-threshold-input').value) || 10000,
      note: overlay.querySelector('#sr-terms-note').value.trim(),
    };
  }

  async function saveTerms(overlay) {
    return Portal.api(
      `/api/admin/portal/sponsorship-requests/${encodeURIComponent(activeRequest.id)}/terms/`,
      {
        method: 'PUT',
        body: termsPayload(overlay),
      }
    );
  }

  async function reviewSelected(overlay, action) {
    const itemIds = [...overlay.querySelectorAll('input[name="sr-item"]:checked')].map(
      (input) => input.value
    );
    if (!itemIds.length) return Portal.toast('Select at least one pending temple', 'error');
    if (
      action === 'reject' &&
      !window.confirm('Reject the selected temple frames? This cannot be undone.')
    )
      return;
    const buttons = overlay.querySelectorAll('.sr-detail-actions button, #sr-save-terms');
    buttons.forEach((button) => {
      button.disabled = true;
    });
    try {
      if (action === 'approve') await saveTerms(overlay);
      const result = await Portal.api(
        `/api/admin/portal/sponsorship-requests/${encodeURIComponent(activeRequest.id)}/review/`,
        {
          method: 'POST',
          body: { action, itemIds, note: overlay.querySelector('#sr-review-note').value.trim() },
        }
      );
      Portal.closeModal();
      Portal.toast(
        action === 'approve'
          ? 'Selected temples approved into the booking pipeline'
          : 'Selected temples rejected',
        'success'
      );
      if (result.results.some((item) => item.stripeUrl))
        Portal.toast('Quoted payment links were issued to the sponsor by email', 'success');
      await load();
    } catch (err) {
      buttons.forEach((button) => {
        button.disabled = false;
      });
      Portal.toast(err.message, 'error');
      if (err.code === 'traffic_threshold_not_met') loadEvidence(overlay);
    }
  }

  async function seedFounder() {
    const button = el('sr-seed-founder');
    if (
      !window.confirm(
        "Seed the founder's nine live projects into resonant flagship frames as complimentary founding placements?"
      )
    )
      return;
    button.disabled = true;
    try {
      const result = await Portal.api('/api/admin/portal/sponsorship-requests/seed-founder/', {
        method: 'POST',
        body: {},
      });
      Portal.toast(
        `Founder placements ready: ${result.seeded} seeded, ${result.reconciled} reconciled, ${result.skipped} skipped`,
        'success'
      );
      await load();
    } catch (err) {
      Portal.toast(err.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  el('sr-seed-founder').addEventListener('click', seedFounder);

  window.SponsorshipRequests = {
    load,
    loadOnce() {
      if (!loaded) load();
    },
  };
})();

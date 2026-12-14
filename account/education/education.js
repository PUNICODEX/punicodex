(function () {
  'use strict';
  var S = window.Sandbox;
  function el(id) { return document.getElementById(id); }
  function roleName(role) { return String(role || 'member').replace(/_/g, ' '); }

  function setProgram(id, enabled, linkId) {
    el(id).classList.toggle('denied', !enabled);
    el(linkId).hidden = !enabled;
  }

  function renderEdits(edits, scholarshipEnabled) {
    if (!edits.length) {
      el('ed-edits').innerHTML = scholarshipEnabled
        ? '<div class="ed-empty">Your first scholarly submission will appear here with its temple, section, and review state.<br>Open the Scholarly Edition when you are ready to begin.</div>'
        : '<div class="ed-empty">Scholarly editing is not part of your current program. Your work lives in the Creative Studio, where you can connect myth to modern visual practice.</div>';
      return;
    }
    el('ed-edits').innerHTML = edits.map(function (edit) {
      return '<div class="ed-edit"><div><strong>' + S.esc(edit.temple_name) + ' · ' + S.esc(edit.section_label) + '</strong><small>/' + S.esc(edit.temple_id) + '/ · updated ' + S.esc(S.fmtDate(edit.updated_at)) + '</small></div>' + S.statusBadge(edit.status) + '</div>';
    }).join('');
  }

  async function init() {
    var me = await S.requireAccount();
    if (!me) return;
    S.mountShell('education', me.account.email, me);
    try {
      var workspace = await S.api('/api/account/education/overview/');
      var institution = workspace.institution;
      el('ed-institution').textContent = institution.name;
      el('ed-scope').textContent = (institution.department || 'Institution-wide membership') + ' · ' + roleName(institution.role) + ' · capabilities enforced by your institution';
      el('ed-role').textContent = roleName(institution.role);
      setProgram('program-scholarship', workspace.programs.scholarship, 'scholarship-link');
      setProgram('program-creatives', workspace.programs.creatives, 'creative-link');
      el('scholarship-access').textContent = workspace.programs.scholarship ? 'Scholarly access enabled' : 'Not in your program';
      el('creative-access').textContent = workspace.programs.creatives ? 'Creative access enabled' : 'Not in your program';
      el('review-link').hidden = !workspace.programs.review;
      el('ed-admin-callout').hidden = !workspace.programs.administration;
      renderEdits(workspace.edits || [], workspace.programs.scholarship);
      el('ed-facts').innerHTML = [
        ['Institution', institution.name],
        ['Department', institution.department || 'Institution-wide'],
        ['Scholarly editing', workspace.programs.scholarship ? 'Enabled' : 'Not assigned'],
        ['Creative publishing', workspace.programs.creatives ? 'Enabled' : 'Not assigned'],
        ['Peer review', workspace.programs.review ? 'Enabled' : 'Not assigned'],
        ['Cohort administration', workspace.programs.administration ? 'Enabled' : 'Not assigned'],
      ].map(function (fact) { return '<div><dt>' + S.esc(fact[0]) + '</dt><dd>' + S.esc(fact[1]) + '</dd></div>'; }).join('');
      el('ed-app').hidden = false;
    } catch (err) {
      el('ed-error').textContent = err.message;
      el('ed-error').hidden = false;
    }
  }

  init().catch(function (err) {
    el('ed-error').textContent = err.message;
    el('ed-error').hidden = false;
  });
})();

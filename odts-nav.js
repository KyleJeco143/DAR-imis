// Adds a "Document Tracking (ODTS)" button to the IMIS sidebar (in its own
// "Records" group, just above the GIS group) and opens odts.html in the main
// area — same pattern as arbo-nav.js. odts.html shares the IMIS login session
// because it is served from the same site and uses the same Supabase project.
(function () {
  'use strict';
  let panel = null;
  let saved = [];

  const style = document.createElement('style');
  style.textContent = '#odts-nav-button[aria-current="page"]{background:#0E4D2B!important;color:#F5F0D8!important}';
  document.head.appendChild(style);

  function close() {
    if (panel) {
      panel.remove();
      panel = null;
      saved.forEach(({ el, display }) => { el.style.display = display; });
      saved = [];
    }
    document.getElementById('odts-nav-button')?.removeAttribute('aria-current');
  }

  function placeGroup(side, group) {
    const gis = document.getElementById('gis-nav-group');
    if (gis && gis.parentElement === side) {
      if (group.nextElementSibling !== gis) side.insertBefore(group, gis);
      return;
    }
    if (group.parentElement !== side) {
      const account = [...side.children].find((el) => el.firstElementChild
        && el.firstElementChild.children.length === 0
        && el.firstElementChild.textContent.trim().toUpperCase() === 'ACCOUNT');
      if (account) side.insertBefore(group, account); else side.appendChild(group);
    }
  }

  function install() {
    const side = document.querySelector('.imis-sidebar');
    const main = document.querySelector('.imis-main');
    if (!side || !main) return;
    const existing = document.getElementById('odts-nav-group');
    if (existing) { placeGroup(side, existing); return; }

    const prototype = [...side.querySelectorAll('button')]
      .filter((b) => !b.id)
      .find((b) => /transparent/i.test(b.style.background || b.style.backgroundColor));
    if (!prototype) return;

    const group = document.createElement('div');
    group.id = 'odts-nav-group';
    group.style.cssText = 'margin-top:14px;border-top:1px solid #dce6d6;padding-top:8px';
    group.innerHTML = '<div style="font-size:9px;font-weight:700;letter-spacing:.12em;color:#8b9987;margin:0 0 5px;text-transform:uppercase">Records</div>';

    const button = document.createElement('button');
    button.id = 'odts-nav-button';
    button.type = 'button';
    button.className = prototype.className;
    button.style.cssText = prototype.style.cssText;
    button.style.width = '100%';
    button.style.whiteSpace = 'normal';
    button.style.textAlign = 'left';
    button.style.background = 'transparent';
    button.style.color = '#0E4D2B';
    button.innerHTML = '<span style="display:flex;align-items:center;gap:10px"><i class="fa-solid fa-file-circle-check" style="width:16px" aria-hidden="true"></i><span>Document Tracking (ODTS)</span></span>';
    button.addEventListener('click', () => {
      close();
      saved = [...main.children].map((el) => ({ el, display: el.style.display }));
      saved.forEach(({ el }) => { el.style.display = 'none'; });
      panel = document.createElement('iframe');
      panel.src = 'odts.html';
      panel.title = 'Document Tracking (ODTS)';
      panel.setAttribute('allow', 'camera');
      panel.style.cssText = 'width:100%;height:calc(100vh - 60px);min-height:720px;border:0';
      main.appendChild(panel);
      button.setAttribute('aria-current', 'page');
      // gis-module.js clears this class on any non-GIS click; set it after its handler runs
      // so React's last-active item is muted and only this button looks selected.
      setTimeout(() => side.classList.add('imis-ext-open'), 0);
    });
    group.appendChild(button);
    placeGroup(side, group);

    side.addEventListener('click', (event) => {
      const target = event.target.closest('button');
      if (target && target !== button && !/sign out/i.test(target.textContent)) close();
    }, true);
  }

  new MutationObserver(install).observe(document.documentElement, { subtree: true, childList: true });
  install();
})();

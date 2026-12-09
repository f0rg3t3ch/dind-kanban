// Accessible view tabs: a tablist of role="tab" buttons, each controlling a role="tabpanel".
// Markup: <nav role="tablist"> with <button role="tab" id aria-controls aria-selected tabindex>
// and panels <div id role="tabpanel" hidden>. Only the selected tab is in the tab order.

const TAB_SELECTOR = '[role="tab"]';

export function initTabs(tablist, { storage = null, key = 'kanban.tab', defaultId = 'tab-board', onChange = null } = {}) {
  if (!tablist) return null;
  const doc = tablist.ownerDocument;
  const tabs = [...tablist.querySelectorAll(TAB_SELECTOR)];
  const idOf = (tab) => tab.getAttribute('id');
  const find = (id) => tabs.find((tab) => idOf(tab) === id) ?? null;
  const panelOf = (tab) => doc.getElementById(tab.getAttribute('aria-controls'));

  let current = null;

  function apply(id) {
    current = id;
    for (const tab of tabs) {
      const on = idOf(tab) === id;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.setAttribute('tabindex', on ? '0' : '-1');
      const panel = panelOf(tab);
      if (panel) panel.hidden = !on;
    }
  }

  function select(id, { focus = false } = {}) {
    const tab = find(id);
    if (!tab) return;
    apply(id);
    try {
      storage?.setItem(key, id);
    } catch {
      // Storage may be blocked or full; the view still switches.
    }
    onChange?.(id);
    if (focus) tab.focus();
  }

  // Initial state: the stored tab if it is known, else defaultId, else the first tab. Does not write storage.
  let initial = null;
  try {
    const stored = storage?.getItem(key);
    if (find(stored)) initial = stored;
  } catch {
    // Unreadable storage falls through to the default.
  }
  if (initial === null) {
    if (find(defaultId)) initial = defaultId;
    else if (tabs.length) initial = idOf(tabs[0]);
  }
  if (initial !== null) apply(initial);

  tablist.addEventListener('click', (event) => {
    const tab = tabs.find((t) => t === event.target || t.contains?.(event.target));
    if (tab) select(idOf(tab));
  });

  tablist.addEventListener('keydown', (event) => {
    if (!tabs.length) return;
    const from = tabs.findIndex((t) => t === event.target || t.contains?.(event.target));
    const here = from === -1 ? tabs.findIndex((t) => idOf(t) === current) : from;
    const last = tabs.length - 1;
    let next;
    switch (event.key) {
      case 'ArrowRight': next = here >= last ? 0 : here + 1; break;
      case 'ArrowLeft': next = here <= 0 ? last : here - 1; break;
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      default: return;
    }
    event.preventDefault();
    select(idOf(tabs[next]), { focus: true });
  });

  return {
    select,
    selected: () => current,
  };
}

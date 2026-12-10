import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_CARDS,
  MAX_RESULT_CAP,
  SearchError,
  compactText,
  dismissConsent,
  parseCardFields,
  pickSuggestion,
  readRequest,
  safeJobUrl,
  safeOlxUrl,
  selectCategory,
  selectOptionInGroup,
  validateRequest,
} from '../olx-search.js';

function fakeConsentPage({ dialog, button, onClick = () => {} }) {
  const buttonLocator = {
    count: async () => button ? 1 : 0,
    isVisible: async () => Boolean(button),
    click: async () => onClick(),
  };
  const dialogLocator = {
    isVisible: async () => Boolean(dialog?.visible),
    innerText: async () => dialog?.text ?? '',
    getByRole: () => buttonLocator,
    waitFor: async ({ state }) => {
      if (state === 'hidden' && dialog?.visible) {
        const error = new Error('Timed out waiting for dialog to hide');
        error.name = 'TimeoutError';
        throw error;
      }
    },
  };
  return {
    getByRole: (role) => {
      assert.equal(role, 'dialog');
      return {
        count: async () => dialog?.visible ? 1 : 0,
        nth: () => dialogLocator,
      };
    },
  };
}

function fakeCategoryPage({ activeCategory = 'Praca', delayedSubmenuMs = 0, hideTarget = false, duplicateTarget = false } = {}) {
  let expanded = false;
  let hoveredParent = false;
  let hoverAt = 0;
  let changedCategory = false;
  const menus = [
    { items: [{ label: 'Praca', count: '63295' }], visible: true },
    { items: [{ label: 'IT / telekomunikacja', count: '253' }, ...(duplicateTarget ? [{ label: 'IT / telekomunikacja', count: '1' }] : [])], visible: true },
  ];
  const isSubmenuReady = () => hoveredParent && Date.now() - hoverAt >= delayedSubmenuMs;
  const visibleItems = (menuIndex) => {
    if (!menus[menuIndex].visible || (menuIndex === 1 && !isSubmenuReady())) return [];
    return menus[menuIndex].items.filter((item) => !(hideTarget && item.label === 'IT / telekomunikacja'));
  };
  const menuNodes = () => menus.flatMap((_, menuIndex) => {
    if (!visibleItems(menuIndex).length) return [];
    return [{
      querySelectorAll: () => visibleItems(menuIndex).map((item) => ({
        querySelector: () => ({ textContent: item.label }),
        innerText: `${item.label}\n${item.count}`,
      })),
    }];
  });
  const menuLocators = menus.map((_, menuIndex) => ({
    getByRole: (role) => {
      assert.equal(role, 'menuitem');
      return {
        nth: (index) => ({
          hover: async () => { hoveredParent = true; hoverAt = Date.now(); },
          click: async () => { if (visibleItems(menuIndex)[index]?.label === 'IT / telekomunikacja') changedCategory = true; },
        }),
      };
    },
  }));
  const categoryButton = {
    waitFor: async () => {},
    innerText: async () => changedCategory ? 'IT / telekomunikacja' : activeCategory,
    getAttribute: async (name) => name === 'aria-expanded' ? String(expanded) : null,
    click: async () => { expanded = !expanded; },
  };
  const allMenus = {
    evaluateAll: async (callback) => callback(menuNodes()),
    nth: (index) => menuLocators[index],
  };
  return {
    getByTestId: (id) => { assert.equal(id, 'category-dropdown'); return categoryButton; },
    getByRole: (role) => { assert.equal(role, 'menu'); return allMenus; },
  };
}

function fakeFilterPage({
  groupRoleCount = 0,
  headingCount = 1,
  sectionCount = 1,
  optionRole = 'checkbox',
  optionCount = 1,
  selected = false,
  hasCheckbox = true,
  hasLabel = true,
} = {}) {
  const state = { selected, clicks: 0 };
  const checkbox = { get checked() { return hasCheckbox ? state.selected : undefined; } };
  const element = {
    hasAttribute: () => false,
    getAttribute: () => null,
    matches: (selector) => optionRole === 'checkbox' && selector === 'input[type="checkbox"]',
    get checked() { return hasCheckbox ? state.selected : undefined; },
    querySelector: (selector) => selector === 'input[type="checkbox"]' && optionRole !== 'checkbox' && hasCheckbox ? checkbox : null,
    closest: () => null,
  };
  const optionLocator = {
    count: async () => optionCount,
    evaluate: async (callback) => callback(element),
    click: async () => { state.clicks += 1; state.selected = !state.selected; },
    locator: (selector) => {
      assert.equal(selector, 'xpath=ancestor::label[1]');
      return {
        count: async () => hasLabel ? 1 : 0,
        click: async () => { state.clicks += 1; state.selected = !state.selected; },
      };
    },
  };
  const group = {
    getByRole: (role, options) => {
      assert.ok(['option', 'checkbox'].includes(role));
      assert.equal(options.name, 'Pełny etat');
      assert.equal(options.exact, true);
      return role === optionRole ? optionLocator : { count: async () => 0 };
    },
  };
  const section = {
    count: async () => sectionCount,
    getByRole: group.getByRole,
  };
  const heading = {
    count: async () => headingCount,
    locator: (selector) => {
      assert.equal(selector, 'xpath=ancestor::section[1]');
      return section;
    },
  };
  const sidebar = {
    count: async () => 1,
    getByText: (text, options) => {
      assert.equal(text, 'Wymiar pracy');
      assert.equal(options.exact, true);
      return heading;
    },
  };
  const semanticGroup = {
    count: async () => groupRoleCount,
    getByRole: group.getByRole,
  };
  return {
    clicks: () => state.clicks,
    selected: () => state.selected,
    getByRole: (role) => {
      if (role === 'group') return semanticGroup;
      if (role === 'complementary') return sidebar;
      throw new Error(`Unexpected role: ${role}`);
    },
  };
}

function fakeSuggestionPage(options, { delayMs = 0 } = {}) {
  let filledAt = null;
  const optionLocator = {
    nth: (index) => ({ click: async () => { assert.equal(options[index].split(/\r?\n/)[0].toLocaleLowerCase(), 'gdynia'); } }),
    evaluateAll: async (_callback, city) => {
      if (filledAt === null || Date.now() - filledAt < delayMs) return [];
      return options.flatMap((text, index) => text.split(/\r?\n/)[0].toLocaleLowerCase() === city.toLocaleLowerCase() ? [index] : []);
    },
  };
  return {
    getByRole: (role) => {
      if (role === 'combobox') {
        return {
          waitFor: async () => {},
          fill: async () => {},
          pressSequentially: async () => { filledAt = Date.now(); },
        };
      }
      assert.equal(role, 'option');
      return optionLocator;
    },
  };
}

const mixedModeListing = {
  position: 1,
  href: '/oferta/praca/frontend-developer-CID4-IDabc123.html',
  title: 'Frontend developer',
  text: 'SPONSOROWANE Frontend developer\nExample Sp. z o.o.\n14 000 - 18 000 zł / mies.\nGdańsk\nPraca zdalna\nPraca hybrydowa\nPełny etat\nOdświeżono dnia 06 listopada 2026',
  paragraphs: [
    'Example Sp. z o.o.',
    '14 000 - 18 000 zł / mies.',
    'Gdańsk',
    'Praca zdalna',
    'Praca hybrydowa',
    'Pełny etat',
    '06 listopada 2026',
  ],
};

test('dismisses only the necessary-cookies choice and waits for the dialog to close', async () => {
  const dialog = { text: 'Dbamy o Twoją prywatność', visible: true };
  let clicks = 0;
  const page = fakeConsentPage({
    dialog,
    button: true,
    onClick: () => { clicks += 1; dialog.visible = false; },
  });
  await dismissConsent(page, { appearanceTimeoutMs: 0, dismissTimeoutMs: 10 });
  assert.equal(clicks, 1);
});

test('does not click unsupported consent choices', async () => {
  let clicks = 0;
  const page = fakeConsentPage({
    dialog: { text: 'Dbamy o Twoją prywatność', visible: true },
    button: false,
    onClick: () => { clicks += 1; },
  });
  await assert.rejects(
    dismissConsent(page, { appearanceTimeoutMs: 0 }),
    (error) => error instanceof SearchError && error.code === 'consent_unresolved',
  );
  assert.equal(clicks, 0);
});

test('waits for a consent dialog that appears shortly after page load', async () => {
  const dialog = { text: 'Dbamy o Twoją prywatność', visible: false };
  const page = fakeConsentPage({
    dialog,
    button: true,
    onClick: () => { dialog.visible = false; },
  });
  setTimeout(() => { dialog.visible = true; }, 10);
  await dismissConsent(page, { appearanceTimeoutMs: 100, dismissTimeoutMs: 10 });
});

test('fails clearly when the consent dialog stays open', async () => {
  const page = fakeConsentPage({
    dialog: { text: 'Dbamy o Twoją prywatność', visible: true },
    button: true,
  });
  await assert.rejects(
    dismissConsent(page, { appearanceTimeoutMs: 0, dismissTimeoutMs: 1 }),
    (error) => error instanceof SearchError && error.code === 'consent_unresolved',
  );
});

test('selects a category by its visible label despite result-count text', async () => {
  const page = fakeCategoryPage();
  await selectCategory(page, 'IT', { timeoutMs: 100 });
  assert.equal(await page.getByTestId('category-dropdown').innerText(), 'IT / telekomunikacja');
});

test('does not reselect the already-active root category before opening its submenu', async () => {
  const page = fakeCategoryPage({ activeCategory: 'IT / telekomunikacja' });
  await selectCategory(page, 'IT', { timeoutMs: 100 });
  assert.equal(await page.getByTestId('category-dropdown').getAttribute('aria-expanded'), 'false');
});

test('fails closed when the active root category does not match the requested path', async () => {
  await assert.rejects(
    selectCategory(fakeCategoryPage({ activeCategory: 'Elektronika' }), 'IT', { timeoutMs: 50 }),
    (error) => error instanceof SearchError && error.code === 'filter_unavailable',
  );
});

test('waits for a delayed category submenu after hovering the parent', async () => {
  const page = fakeCategoryPage({ delayedSubmenuMs: 20 });
  await selectCategory(page, 'IT', { timeoutMs: 150 });
  assert.equal(await page.getByTestId('category-dropdown').innerText(), 'IT / telekomunikacja');
});

test('reports a missing category after a bounded wait', async () => {
  await assert.rejects(
    selectCategory(fakeCategoryPage({ hideTarget: true }), 'IT', { timeoutMs: 30 }),
    (error) => error instanceof SearchError && error.code === 'filter_unavailable',
  );
});

test('fails closed when a category label is ambiguous', async () => {
  await assert.rejects(
    selectCategory(fakeCategoryPage({ duplicateTarget: true }), 'IT', { timeoutMs: 50 }),
    (error) => error instanceof SearchError && error.code === 'schema_changed',
  );
});

test('resolves a plain filter heading and checks its nested checkbox', async () => {
  const page = fakeFilterPage();
  await selectOptionInGroup(page, 'Wymiar pracy', 'Pełny etat', true);
  assert.equal(page.clicks(), 1);
  assert.equal(page.selected(), true);
});

test('does not click a checkbox that already has the requested state', async () => {
  const page = fakeFilterPage({ selected: true });
  await selectOptionInGroup(page, 'Wymiar pracy', 'Pełny etat', true);
  assert.equal(page.clicks(), 0);
});

test('clicks the checkbox label to clear an already-selected exclusion', async () => {
  const page = fakeFilterPage({ selected: true });
  await selectOptionInGroup(page, 'Wymiar pracy', 'Pełny etat', false);
  assert.equal(page.clicks(), 1);
  assert.equal(page.selected(), false);
});

test('keeps supporting a named ARIA group with option-role items', async () => {
  const page = fakeFilterPage({ groupRoleCount: 1, optionRole: 'option' });
  await selectOptionInGroup(page, 'Wymiar pracy', 'Pełny etat', true);
  assert.equal(page.clicks(), 1);
  assert.equal(page.selected(), true);
});

test('fails closed when a filter heading is missing or ambiguous', async () => {
  await assert.rejects(
    selectOptionInGroup(fakeFilterPage({ headingCount: 0 }), 'Wymiar pracy', 'Pełny etat', true),
    (error) => error instanceof SearchError && error.code === 'schema_changed' && /Wymiar pracy/.test(error.message),
  );
  await assert.rejects(
    selectOptionInGroup(fakeFilterPage({ headingCount: 2 }), 'Wymiar pracy', 'Pełny etat', true),
    (error) => error instanceof SearchError && error.code === 'schema_changed' && /ambiguous/.test(error.message),
  );
});

test('fails closed when an option is missing, ambiguous, or has unreadable state', async () => {
  await assert.rejects(
    selectOptionInGroup(fakeFilterPage({ optionCount: 0 }), 'Wymiar pracy', 'Pełny etat', true),
    (error) => error instanceof SearchError && error.code === 'filter_unavailable',
  );
  await assert.rejects(
    selectOptionInGroup(fakeFilterPage({ optionCount: 2 }), 'Wymiar pracy', 'Pełny etat', true),
    (error) => error instanceof SearchError && error.code === 'schema_changed' && /ambiguous/.test(error.message),
  );
  await assert.rejects(
    selectOptionInGroup(fakeFilterPage({ hasCheckbox: false }), 'Wymiar pracy', 'Pełny etat', true),
    (error) => error instanceof SearchError && error.code === 'schema_changed' && /selection state/.test(error.message),
  );
});

test('waits for delayed OLX location suggestions', async () => {
  await pickSuggestion(fakeSuggestionPage(['Gdynia\nGdynia, Pomorskie'], { delayMs: 25 }), 'Gdynia', { timeoutMs: 100 });
});

test('reports no location suggestions after the bounded wait', async () => {
  await assert.rejects(
    pickSuggestion(fakeSuggestionPage([]), 'Gdynia', { timeoutMs: 10 }),
    (error) => error instanceof SearchError && error.code === 'location_suggestions_missing',
  );
});

test('matches the exact primary suggestion label, not city-district variants', async () => {
  await pickSuggestion(fakeSuggestionPage(['Gdynia\nGdynia, Pomorskie', 'Gdynia, Babie Doły\\nGdynia, Pomorskie']), 'Gdynia', { timeoutMs: 100 });
});

test('preserves strict ambiguity handling when multiple exact location suggestions match', async () => {
  await assert.rejects(
    pickSuggestion(fakeSuggestionPage(['Gdynia\nGdynia, Pomorskie', 'Gdynia\nGdynia, another region']), 'Gdynia', { timeoutMs: 100 }),
    (error) => error instanceof SearchError && error.code === 'ambiguous_location',
  );
});

test('matches location suggestions without case or accent sensitivity', async () => {
  await pickSuggestion(fakeSuggestionPage(['gdynia']), 'Gdynia', { timeoutMs: 100 });
});

test('reads a JSON request from a file without contacting OLX', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'olx-search-test-'));
  const requestPath = join(directory, 'request.json');
  const request = { job_category: 'IT', employment_type: { require: ['full_time'] }, result_cap: 3 };
  try {
    await writeFile(requestPath, JSON.stringify(request));
    assert.deepEqual(await readRequest(requestPath), request);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validates resolved portal filters and location inputs', () => {
  const request = validateRequest({
    job_category: 'IT',
    employment_type: { require: ['full_time'] },
    work_mode: { require: ['remote'] },
    location: { city: 'Gdańsk', country: 'PL', radius_km: 30 },
    result_cap: 5,
  });
  assert.equal(request.result_cap, 5);
  assert.deepEqual(request.work_mode.require, ['remote']);
});

test('rejects unknown fields and preference actions as filter inputs', () => {
  assert.throws(() => validateRequest({ result_cap: 5, sort: 'oldest' }), /Unknown request fields/);
  assert.throws(() => validateRequest({ result_cap: 5, work_mode: { prefer: ['remote'] } }), /not a portal-filter input/);
});

test('rejects invalid slugs and unsupported locations', () => {
  assert.throws(() => validateRequest({ result_cap: 5, work_mode: { require: ['everywhere'] } }), /registered slugs/);
  assert.throws(() => validateRequest({ result_cap: 5, location: { city: 'Paris', country: 'FR' } }), /support country PL/);
  assert.throws(() => validateRequest({ result_cap: 5, location: { city: 'Gdańsk', country: 'PL', radius_km: 101 } }), /No OLX radius option/);
});

test('candidate budget is at most twice the final cap and hard-capped', () => {
  assert.equal(Math.min(5 * 2, MAX_CARDS), 10);
  assert.equal(Math.min(100 * 2, MAX_CARDS), MAX_CARDS);
  assert.equal(MAX_RESULT_CAP, 25);
  assert.equal(validateRequest({ result_cap: 100 }).result_cap, 100);
});

test('normalizes multiple work-mode labels without treating one as an exclusion', () => {
  const card = parseCardFields(mixedModeListing);
  assert.deepEqual(card.work_mode_labels, ['Praca zdalna', 'Praca hybrydowa']);
  assert.equal(card.title, 'Frontend developer');
  assert.equal(card.employer, 'Example Sp. z o.o.');
  assert.equal(card.location_text, 'Gdańsk');
  assert.equal(card.salary_text, '14 000 - 18 000 zł / mies.');
  assert.equal(card.promoted, true);
  assert.equal(card.untrusted, true);
});

test('extracts work-mode labels from OLX card summary buttons', () => {
  const card = parseCardFields({
    href: '/oferta/praca/developer-CID4-IDx12345.html',
    title: 'Developer',
    paragraphs: ['Example Sp. z o.o.', 'Gdańsk', 'Pełny etat', 'Odświeżono dnia 06 listopada 2026'],
    buttonTexts: ['Miejsce pracy: Praca hybrydowa, Praca zdalna', 'Obserwuj'],
  });
  assert.deepEqual(card.work_mode_labels, ['Praca hybrydowa', 'Praca zdalna']);
  assert.deepEqual(card.employment_labels, ['Pełny etat']);
});

test('leaves absent card fields unknown instead of inferring them', () => {
  const card = parseCardFields({ href: '/oferta/praca/it-CID4-IDx12345.html', title: 'Developer', paragraphs: [] });
  assert.equal(card.employer, null);
  assert.equal(card.location_text, null);
  assert.equal(card.salary_text, null);
  assert.deepEqual(card.work_mode_labels, []);
});

test('restricts job links to OLX job listing paths', () => {
  assert.equal(safeJobUrl('/oferta/praca/test-CID4-IDabcde.html').hostname, 'www.olx.pl');
  assert.throws(() => safeJobUrl('/myaccount/answers/'), /outside its job-listing pages/);
});

test('rejects links outside OLX before navigation or output', () => {
  assert.throws(() => safeOlxUrl('https://example.com/listing'), /outside its HTTPS site/);
  assert.throws(() => safeOlxUrl('http://www.olx.pl/praca/'), /outside its HTTPS site/);
  assert.equal(safeOlxUrl('/oferta/praca/test-CID4-IDabcde.html').hostname, 'www.olx.pl');
});

test('bounds and sanitizes ad-derived text', () => {
  assert.equal(compactText('hello\u0000   world'), 'hello world');
  assert.equal(compactText('abcdef', 3), 'abc');
});

test('returns a classified error for unexpected result hosts', () => {
  assert.throws(() => safeOlxUrl('https://evil.olx.pl.evil.example/path'), (error) => error instanceof SearchError && error.code === 'unexpected_host');
  assert.throws(() => safeOlxUrl('https://accounts.olx.pl/'), (error) => error instanceof SearchError && error.code === 'unexpected_host');
});

// Unit checks for 1.0.5: the weekly plan's 3-day free trial is ended in the
// store when 1.0.5 goes live. Before and after that day the app says only
// what StoreKit reports for the Apple ID: with no introductory offer nothing
// on first launch or on an upgrade screen promises a trial, nothing asks for
// notifications and no reminder is scheduled, in all five languages. The
// store text names the three plans with no trial.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';

const O = await import('../src/offer.ts');
const I = await import('../src/i18n.ts');
const ROOT = new URL('..', import.meta.url).pathname;
const read = (f) => readFileSync(`${ROOT}${f}`, 'utf8');
/** Code without its comments. */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(`${dir}/${f}`).isDirectory() ? walk(`${dir}/${f}`) : /\.tsx?$/.test(f) ? [`${dir}/${f}`] : []));
const SRC = [...walk(`${ROOT}src`), `${ROOT}App.tsx`].map((f) => f.slice(ROOT.length)).filter((f) => !f.startsWith('src/strings/'));
const meta = read('store/metadata.md');
const section = (h) => meta.split(/\n## /).find((s) => s.startsWith(h)).split('\n').slice(1).join('\n').trim();

const FREE_3_DAYS = { price: 0, periodNumberOfUnits: 3, periodUnit: 'DAY' };

/** Words that promise or describe a trial or its reminder, by language. */
const TRIAL_WORDS = {
  en: /\btrial|days? free|free for|try it free|no payment|\bremind|day before|renews tomorrow/i,
  de: /testzeitraum|kostenloser test\b|kostenlos testen|\bteste .{1,20} kostenlos|der test endet|keine zahlung|erinner|tag vor|verlängert sich morgen/i,
  fr: /\bessai|essay(ez|er) gratuitement|aucun paiement|rappel|préviendrons|la veille|se renouvelle demain/i,
  es: /\b(la|tu) prueba\b|pruébalo|probar gratis|sin pago|\baviso\b|avisaremos|el día antes|se renueva mañana/i,
  it: /della prova\b|prova gratis|prova gratuita|provalo|nessun pagamento|promemoria|avviseremo|il giorno prima|si rinnova domani/i,
};

/**
 * Every dictionary entry that mentions a trial or its reminder. Each one is
 * shown only behind a check of what StoreKit reports (the tests below).
 */
const TRIAL_KEYS = [
  'offer.free',
  'offer.weekly',
  'paywall.noPayment',
  'paywall.trialThen',
  'paywall.withTrial',
  'purchase.reminderNote',
  'reminder.body',
  'reminder.title',
  'welcome.after',
  'welcome.afterSub',
  'welcome.dayBefore',
  'welcome.dayBeforeSub',
  'welcome.remindTitle',
  'welcome.trialLine',
  'welcome.trialTitle',
  'welcome.tryFree',
];

/** Every entry as [path, text]. A function is called with neutral arguments, so only its own words are read, not what is passed in. */
function entries(dict, path = '') {
  return Object.entries(dict).flatMap(([k, v]) => {
    const p = path ? `${path}.${k}` : k;
    if (typeof v === 'string') return [[p, v]];
    if (typeof v === 'function') {
      let out;
      try {
        out = v('X', 'Y', 'Z', 'W');
      } catch {
        out = null;
      }
      return [[p, typeof out === 'string' ? out : String(v)]];
    }
    return entries(v, p);
  });
}

test('no trial: no introductory offer from StoreKit gives no trial length and no label, eligible or not, in every language', () => {
  try {
    for (const lang of I.LANGUAGES) {
      I.setLocale([lang]);
      for (const intro of [null, undefined]) {
        assert.equal(O.trialLength(intro), null, lang);
        assert.equal(O.trialLabelFrom(intro, true), null, lang);
        assert.equal(O.trialLabelFrom(intro, false), null, lang);
      }
      // A paid introductory offer is not a free trial, and neither is one with no length.
      assert.equal(O.trialLength({ ...FREE_3_DAYS, price: 0.99 }), null, lang);
      assert.equal(O.trialLength({ ...FREE_3_DAYS, periodNumberOfUnits: 0 }), null, lang);
      // The trial still in the store, but this Apple ID has used it: the plain price too.
      assert.equal(O.trialLabelFrom(FREE_3_DAYS, false), null, lang);
      assert.ok(O.trialLabelFrom(FREE_3_DAYS, true), lang);
    }
  } finally {
    I.setLocale(['en-US']);
  }
});

test('no trial: the plan order and the preselected plan are what they were (weekly first on first launch, lifetime first in the app)', () => {
  assert.deepEqual(O.planOrder(true), ['WEEKLY', 'ANNUAL', 'LIFETIME']);
  assert.deepEqual(O.planOrder(false), ['LIFETIME', 'ANNUAL', 'WEEKLY']);
  assert.equal(O.preselect(['WEEKLY', 'ANNUAL', 'LIFETIME'], true), 'WEEKLY');
  assert.equal(O.preselect(['WEEKLY', 'ANNUAL', 'LIFETIME'], false), 'LIFETIME');
  // The order takes no account of a trial: one argument, onboarding or not.
  assert.equal(O.planOrder.length, 1);
});

test('no trial: the disclosure names all three plans with their store prices and says nothing of a trial, in every language', () => {
  const prices = { weekly: '4,99 €', yearly: '19,99 €', lifetime: '39,99 €' };
  try {
    for (const lang of I.LANGUAGES) {
      I.setLocale([lang]);
      const words = TRIAL_WORDS[lang];
      for (const trialLength of [null, undefined]) {
        const d = O.disclosureText({ ...prices, trialLength });
        for (const p of Object.values(prices)) assert.ok(d.includes(p), `${lang} misses ${p}`);
        assert.match(d, /24/, `${lang} misses the 24 hours`);
        assert.ok(!words.test(d), `${lang}: ${d}`);
      }
      // The store did not answer: still no trial.
      assert.ok(!words.test(O.disclosureText({})), `${lang}: ${O.disclosureText({})}`);
      // With a trial, the weekly sentence carries it.
      const withTrial = O.disclosureText({ ...prices, trialLength: O.trialLength(FREE_3_DAYS) });
      assert.ok(words.test(withTrial), `${lang}: ${withTrial}`);
      assert.ok(withTrial.includes(O.trialLength(FREE_3_DAYS)), lang);
    }
  } finally {
    I.setLocale(['en-US']);
  }
  assert.match(O.disclosureText({ weekly: '$4.99', yearly: '$19.99', lifetime: '$39.99' }), /^Yearly \$19\.99\/year is an auto-renewing subscription billed once a year until cancelled\. Weekly \$4\.99\/week is an auto-renewing subscription billed once a week until cancelled\. Lifetime \$39\.99 is a one-time purchase, not a subscription\. /);
});

test('no trial: the only words about a trial or a reminder are in the entries the store check guards, in every language', () => {
  for (const lang of I.LANGUAGES) {
    const all = entries(I.DICTIONARIES[lang]);
    // The list names real entries.
    for (const k of TRIAL_KEYS) assert.ok(all.some(([p]) => p === k), `${k} is not in ${lang}`);
    const outside = all.filter(([p, s]) => TRIAL_WORDS[lang].test(s) && !TRIAL_KEYS.includes(p)).map(([p, s]) => `${p}: ${s}`);
    assert.deepEqual(outside, [], `${lang}: a trial or reminder word outside the guarded entries`);
    // The headlines and their lines never promise a trial.
    for (const r of Object.values(I.DICTIONARIES[lang].paywall.reasons)) assert.ok(!TRIAL_WORDS[lang].test(`${r.title} ${r.line}`), `${lang}: ${r.title}`);
  }
  // The word lists bite: each language's trial screen, reminder and notification are caught.
  for (const lang of I.LANGUAGES) {
    const hit = entries(I.DICTIONARIES[lang]).filter(([, s]) => TRIAL_WORDS[lang].test(s)).map(([p]) => p);
    for (const k of ['welcome.trialTitle', 'welcome.tryFree', 'welcome.remindTitle', 'welcome.dayBeforeSub', 'reminder.title', 'reminder.body', 'purchase.reminderNote', 'paywall.noPayment', 'offer.weekly']) assert.ok(hit.includes(k), `${lang}: the word list misses ${k}`);
  }
});

test('no trial: each guarded entry is read in one place, behind the store check', () => {
  const uses = (re) => SRC.filter((f) => re.test(strip(read(f))));
  // The trial and reminder screens: only inside TrialSteps, which shows nothing until an offer is known.
  const welcome = strip(read('src/screens/Welcome.tsx'));
  const steps = welcome.indexOf('export function TrialSteps');
  const page = welcome.indexOf('function Page(');
  assert.ok(steps > 0 && page > steps);
  for (const k of ['trialTitle', 'trialLine', 'tryFree', 'today', 'todaySub', 'dayBefore', 'dayBeforeSub', 'after', 'afterSub', 'remindTitle', 'remindLine']) {
    const re = new RegExp(`t\\.welcome\\.${k}\\b`, 'g');
    assert.deepEqual(uses(new RegExp(`t\\.welcome\\.${k}\\b`)), ['src/screens/Welcome.tsx'], k);
    const at = [...welcome.matchAll(re)].map((m) => m.index);
    assert.equal(at.length, 1, k);
    assert.ok(at[0] > steps && at[0] < page, `${k} is outside TrialSteps`);
  }
  // "No payment now": on the trial screen, and on the paywall only when the picked plan has a trial this Apple ID can get.
  assert.deepEqual(uses(/t\.paywall\.noPayment\b/), ['src/screens/Paywall.tsx', 'src/screens/Welcome.tsx']);
  assert.match(welcome, /\{noPayment && \(\s*<View style=\{styles\.noPaymentRow\}>[\s\S]{0,200}\{t\.paywall\.noPayment\}/);
  assert.equal(welcome.match(/^\s+noPayment$/gm)?.length, 1, '"No payment now" only on the trial screen');
  const pay = strip(read('src/screens/Paywall.tsx'));
  assert.match(pay, /\{selected && trialLabel\(selected, trialEligible\) \? \(\s*<View style=\{styles\.checkLine\}>[\s\S]{0,200}\{t\.paywall\.noPayment\}/);
  // The headline, the weekly row and the "Pro is on" note.
  assert.deepEqual(uses(/t\.paywall\.withTrial\b/), ['src/screens/Paywall.tsx']);
  assert.match(pay, /const headline = shownTrial \? t\.paywall\.withTrial\(copy\.title, shownTrial\) : copy\.title;/);
  assert.deepEqual(uses(/t\.paywall\.trialThen\b/), ['src/screens/Paywall.tsx']);
  assert.match(pay, /: weeklyTrial\s*\? t\.paywall\.trialThen\(weeklyTrial, p\.product\.priceString\)\s*: t\.paywall\.perWeek\(p\.product\.priceString\);/);
  assert.deepEqual(uses(/t\.purchase\.reminderNote\b/), ['src/screens/Paywall.tsx']);
  assert.match(pay, /\$\{reminded \? t\.purchase\.reminderNote : ''\}/);
  // The notification's words and "3 days free".
  assert.deepEqual(uses(/t\.reminder\./), ['src/reminder.ts']);
  assert.deepEqual(uses(/\bt\.offer\.free\b/), ['src/offer.ts']);
  // Settings says nothing of a trial.
  assert.ok(!/trial|remind/i.test(strip(read('src/screens/Settings.tsx')).replace(/cancelTrialReminder|'\.\.\/reminder'/g, '')));
});

test('first launch: the trial and reminder screens come only from an offer StoreKit reports and this Apple ID can get; otherwise straight to the paywall', () => {
  const welcome = strip(read('src/screens/Welcome.tsx'));
  assert.match(welcome, /const pkg = off\?\.weekly;\s*if \(!pkg\) return null;\s*if \(!trialLabel\(pkg, await getTrialEligibleIds\(\[pkg\]\)\)\) return null;\s*const length = trialLength\(pkg\.product\.introPrice\);\s*if \(!length\) return null;/);
  assert.match(welcome, /offerPromise = loadTrialOffer\(\)\.catch\(\(\) => null\)/, 'a failed check counts as no offer');
  assert.match(welcome, /if \(o\) setOffer\(o\);\s*else onDone\(\);/, 'no offer: TrialSteps hands straight on to the paywall');
  assert.match(welcome, /if \(!offer\) \{\s*return \(\s*<View[^>]*>\s*<ActivityIndicator/, 'nothing about a trial shows while it waits');
  // App.tsx: "Sign here" leads to TrialSteps, and TrialSteps leads to the paywall.
  const app = strip(read('App.tsx'));
  assert.match(app, /\{\(step === 'trial' \|\| step === 'paywall'\) && <TrialSteps onDone=\{openOnboardingPaywall\} \/>\}/);
  assert.match(app, /<PaywallModal privacyUrl=\{PRIVACY_URL\} onboarding \/>/);
});

test('upgrade screens: trial wording only from the weekly package StoreKit reports and this Apple ID can get', () => {
  const pay = strip(read('src/screens/Paywall.tsx'));
  const trial = strip(read('src/trial.ts'));
  assert.match(trial, /const ids = pkgs\.filter\(\(p\) => trialLength\(p\.product\.introPrice\) != null\)/);
  assert.match(trial, /if \(!isBillingAvailable\(\) \|\| ids\.length === 0\) return new Set\(\);/, 'no offer: no eligibility call, no trial');
  assert.match(trial, /\} catch \{\s*return new Set\(\);/, 'unknown counts as no');
  assert.match(trial, /return trialLabelFrom\(pkg\.product\.introPrice, eligible\.has\(pkg\.product\.identifier\)\);/);
  assert.match(pay, /const weeklyTrial = trialLabel\(weeklyPkg, trialEligible\);/);
  assert.match(pay, /const shownTrial = onboarding \? weeklyTrial : null;/);
  assert.match(pay, /trialLength: weeklyTrial \? trialLength\(weeklyPkg\?\.product\.introPrice\) : null,/);
});

test('notifications: asked only on the reminder screen, scheduled only for an Apple ID in a free trial that renews', () => {
  const callers = SRC.filter((f) => /requestReminderPermission\(\)/.test(strip(read(f))) && !f.endsWith('reminder.ts'));
  assert.deepEqual(callers, ['src/screens/Welcome.tsx']);
  const welcome = strip(read('src/screens/Welcome.tsx'));
  assert.ok(welcome.indexOf('await requestReminderPermission()') > welcome.indexOf('t.welcome.remindTitle'));
  assert.deepEqual(SRC.filter((f) => /Notifications\.(requestPermissionsAsync|scheduleNotificationAsync)/.test(strip(read(f)))), ['src/reminder.ts']);
  const r = strip(read('src/reminder.ts'));
  assert.equal(r.match(/scheduleNotificationAsync\(/g).length, 1);
  assert.match(r, /if \(!ent \|\| ent\.periodType !== 'TRIAL'\) return \{ active: false, willRenew: false, expiresMs: null \};/);
  const sched = r.slice(r.indexOf('export async function scheduleTrialReminderIfTrial'));
  assert.ok(sched.indexOf('if (!trial?.active || !trial.willRenew) return false;') > 0);
  assert.ok(sched.indexOf('if (!trial?.active || !trial.willRenew) return false;') < sched.indexOf('scheduleNotificationAsync('));
  assert.match(sched, /if \(!perm\.granted\) return false;/, 'never asks from here');
  assert.match(r, /if \(trial && \(!trial\.active \|\| !trial\.willRenew\)\) await cancelTrialReminder\(\);/, 'a reminder left over from a finished trial is dropped');
});

test('store text: the description and the review note name the three plans with no trial; What’s New for 1.0.5', () => {
  assert.match(meta, /^# Signature Maker, App Store metadata \(1\.0\.5\)/);
  const d = section('Description');
  assert.match(d, /and the date and text stamps\. Weekly, yearly, or lifetime with one payment\.\n/);
  assert.ok(!/trial|introductory|new subscribers|days free/i.test(d), 'the description says nothing of a trial');
  assert.ok(!/trial|days free/i.test(section('Promotional text')));
  const n = section('App Review note');
  assert.match(n, /Three plans: Weekly and Yearly \(auto-renewing subscriptions\) and Lifetime \(one payment\), each with its price from the App Store\./);
  assert.ok(!/3-day|weekly with a/i.test(n), 'the review note promises no trial');
  assert.match(n, /only when the App Store reports a free introductory offer on Weekly that the Apple ID can still get/);
  assert.match(n, /With no such offer they are skipped and nothing asks for notifications\./);
  const w = section("What's New (1.0.5)");
  assert.match(w, /Small fixes and improvements\./);
  for (const line of ['Kleine Fehlerbehebungen und Verbesserungen.', 'Petites corrections et améliorations.', 'Pequeñas correcciones y mejoras.', 'Piccole correzioni e miglioramenti.']) assert.ok(w.includes(line), line);
  assert.ok(meta.indexOf("## What's New (1.0.5)") < meta.indexOf("## What's New (1.0.4)"));
  assert.match(section('Pricing and RevenueCat'), /3-day free trial \(introductory offer\) is ended in App Store Connect when 1\.0\.5 goes live/);
  for (const s of [d, n, w]) assert.ok(!/\u2014|!/.test(s));
});

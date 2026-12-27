import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Linking, Modal, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PurchasesOffering, PurchasesPackage } from 'react-native-purchases';
import { useTheme, radius, space, tabular, type, Theme } from '../theme';
import { useApp } from '../state';
import type { PaywallReason } from '../gates';
import { getOffering, purchasePackage, restorePurchases, isBillingAvailable } from '../purchases';
import { getTrialEligibleIds, inFreeTrial, trialLabel, withTrialWait } from '../trial';
import { purchaseReview } from '../rules';
import { maybeRequestReview } from '../reviews';
import { defaultSignature } from '../library';
import MarkView from '../ui/MarkView';
import { cancelTrialReminder, scheduleTrialReminderIfTrial } from '../reminder';
import { disclosureText, planOrder, planTitle, planTypeOf, preselect, PlanType, trialLength } from '../offer';
import { t } from '../i18n';
import { money } from '../format';
import { TERMS_URL } from '../links';
import Glyph from '../ui/Glyph';
import { GlyphButton, InkButton, Tap } from '../ui/Kit';
import { MODAL_ANIMATION } from '../ui/motion';

/** On the first-launch paywall the close button appears after this delay. */
const ONBOARDING_CLOSE_DELAY_MS = 3000;

/**
 * Two paywalls in one component (the engine's, from Migraine Log, Image to
 * Text, Pumping and Odo 1.0.6), now with three rows: signature_pro_weekly
 * ($rc_weekly), signature_pro_yearly ($rc_annual) and
 * signature_pro_lifetime ($rc_lifetime, one-time).
 *  - onboarding: after "Sign here" (and the trial and reminder screens,
 *    when the store offers a trial). Weekly first and preselected; trial
 *    wording only when StoreKit reports a free trial on Weekly and this
 *    Apple ID can get it, otherwise the plain weekly price; the close
 *    button appears after 3 seconds.
 *  - in-app (second export, second signed document, a locked pen, font or
 *    stamp, Settings): "Lifetime, pay once" first and preselected, no trial
 *    advertised.
 * Prices and trial lengths always come from StoreKit. Restore on both.
 */
export default function PaywallModal({ privacyUrl, onboarding = false, nested = false }: { privacyUrl: string; onboarding?: boolean; nested?: boolean }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const compact = height < 760;
  const { paywall, hidePaywall, setIsPro, nestedPaywall, library } = useApp();
  // Onboarding: the signature they just made, small at the top.
  const mine = onboarding ? defaultSignature(library) : null;
  // The nested copy shows while a full-screen modal is up; the root copy otherwise.
  const visible = paywall != null && nested === nestedPaywall;
  const reason: PaywallReason = onboarding ? 'pro' : paywall ?? 'pro';
  const [offering, setOffering] = useState<PurchasesOffering | null>(null);
  const [selected, setSelected] = useState<PurchasesPackage | null>(null);
  const [trialEligible, setTrialEligible] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [purchasing, setPurchasing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [canClose, setCanClose] = useState(!onboarding);

  useEffect(() => {
    if (!visible || !onboarding) return;
    setCanClose(false);
    const t = setTimeout(() => setCanClose(true), ONBOARDING_CLOSE_DELAY_MS);
    return () => clearTimeout(t);
  }, [visible, onboarding]);

  useEffect(() => {
    if (!visible) return;
    setLoading(true);
    (async () => {
      const off = await getOffering();
      setOffering(off);
      setTrialEligible(await withTrialWait(getTrialEligibleIds(off?.availablePackages ?? []), new Set<string>()));
      const pkgs = (off?.availablePackages ?? []).filter((p) => planTypeOf(p.packageType) != null);
      const pick = preselect(pkgs.map((p) => p.packageType), onboarding);
      setSelected(pkgs.find((p) => p.packageType === pick) ?? null);
      setLoading(false);
    })();
  }, [visible, onboarding]);

  const close = () => {
    if (canClose) hidePaywall();
  };

  const buy = async () => {
    if (!selected) return;
    setPurchasing(true);
    const res = await purchasePackage(selected);
    setPurchasing(false);
    if (res.ok && res.isPro) {
      setIsPro(true);
      hidePaywall();
      const reminded = await scheduleTrialReminderIfTrial();
      if (onboarding) {
        // A trial that just started is a good moment to ask for a rating; the app opening with Pro on says the rest.
        const ask = purchaseReview({ onboarding, isPro: true, inTrial: await inFreeTrial() });
        if (ask) maybeRequestReview(ask);
      } else {
        Alert.alert(t.purchase.proOn, `${t.purchase.proBody}${reminded ? t.purchase.reminderNote : ''}`);
      }
    } else if (res.ok) {
      Alert.alert(t.purchase.paidNotShowing, t.purchase.paidNotShowingBody);
    } else if (!res.userCancelled && res.error) {
      Alert.alert(t.purchase.failed, res.error);
    }
  };

  const onRestore = async () => {
    if (restoring) return;
    setRestoring(true);
    const res = await restorePurchases();
    setRestoring(false);
    if (res.ok) cancelTrialReminder();
    if (res.ok && res.isPro) {
      setIsPro(true);
      hidePaywall();
      Alert.alert(t.purchase.proBack, t.purchase.proBody);
    } else if (res.ok) {
      Alert.alert(t.purchase.nothing, t.purchase.nothingBody);
    } else {
      Alert.alert(t.purchase.restoreFailed, res.error ?? t.common.tryAgain);
    }
  };

  const order = planOrder(onboarding);
  const packages = [...(offering?.availablePackages ?? [])]
    .filter((p) => planTypeOf(p.packageType) != null)
    .sort((a, b) => order.indexOf(a.packageType as PlanType) - order.indexOf(b.packageType as PlanType));
  const weeklyPkg = packages.find((p) => p.packageType === 'WEEKLY');
  const yearlyPkg = packages.find((p) => p.packageType === 'ANNUAL');
  const lifetimePkg = packages.find((p) => p.packageType === 'LIFETIME');
  const weeklyTrial = trialLabel(weeklyPkg, trialEligible);
  const shownTrial = onboarding ? weeklyTrial : null;

  // The only price the app works out itself (the yearly price over 52 weeks), in the store's currency and the device's number format.
  const yearlyPerWeek = yearlyPkg?.product.price ? t.paywall.perWeek(money(yearlyPkg.product.price / 52, yearlyPkg.product.currencyCode)) : null;

  const disclosure = disclosureText({
    weekly: weeklyPkg?.product.priceString,
    yearly: yearlyPkg?.product.priceString,
    lifetime: lifetimePkg?.product.priceString,
    trialLength: weeklyTrial ? trialLength(weeklyPkg?.product.introPrice) : null,
  });

  const copy = t.paywall.reasons[reason];
  const headline = shownTrial ? t.paywall.withTrial(copy.title, shownTrial) : copy.title;
  const keepGoing = reason === 'export' || reason === 'document';

  return (
    <Modal visible={visible} animationType={MODAL_ANIMATION} presentationStyle="fullScreen" onRequestClose={close}>
      <View style={[styles.container, { backgroundColor: theme.bg, paddingTop: insets.top }]}>
        <ScrollView contentContainerStyle={styles.scroll}>
          {/* Holds its space while hidden so nothing jumps when the close button appears. */}
          <View style={[styles.closeRow, { opacity: canClose ? 1 : 0 }]} accessibilityElementsHidden={!canClose} importantForAccessibility={canClose ? 'auto' : 'no-hide-descendants'}>
            <GlyphButton theme={theme} glyph="close" label={keepGoing ? t.paywall.closeWithMark : t.common.close} onPress={close} disabled={!canClose} color={theme.inkSoft} />
          </View>

          {mine ? (
            <View style={[styles.pad, styles.mine]}>
              <View style={[styles.minePaper, { backgroundColor: theme.paper, borderColor: theme.edge }]}>
                <MarkView mark={mine.main} height={40} maxWidth={150} label={t.paywall.yourSignature} />
              </View>
              <Text style={[type.strong, { color: theme.ink, flex: 1 }]}>{t.paywall.signatureSaved}</Text>
            </View>
          ) : null}
          <Text style={[type.title, styles.pad, compact || mine ? { marginTop: space.m } : { marginTop: space.l }, { color: theme.ink }]} accessibilityRole="header">
            {headline}
          </Text>
          <Text style={[type.body, styles.pad, styles.line, { color: theme.inkSoft }]}>{copy.line}</Text>
          {mine ? null : (
            <Text style={[type.body, styles.pad, styles.line, { color: theme.inkSoft }]}>
              {keepGoing ? t.paywall.orClose : t.paywall.alwaysFree}
            </Text>
          )}

          {loading ? (
            <ActivityIndicator style={{ marginVertical: space.xl }} color={theme.inkSoft} />
          ) : packages.length === 0 || !isBillingAvailable() ? (
            <Text style={[type.body, styles.unavailable, { color: theme.inkSoft }]}>{t.paywall.unavailable}</Text>
          ) : (
            <View style={[styles.plans, compact && { marginTop: space.l }, { backgroundColor: theme.surface, borderColor: theme.edge }]} accessibilityRole="radiogroup">
              {packages.map((p, i) => {
                const plan = p.packageType as PlanType;
                const on = selected?.identifier === p.identifier;
                const title = planTitle(plan);
                const line =
                  plan === 'ANNUAL'
                    ? t.paywall.perYear(p.product.priceString, yearlyPerWeek)
                    : plan === 'LIFETIME'
                      ? t.paywall.once(p.product.priceString)
                      : weeklyTrial
                        ? t.paywall.trialThen(weeklyTrial, p.product.priceString)
                        : t.paywall.perWeek(p.product.priceString);
                return (
                  <Tap
                    key={p.identifier}
                    onPress={() => setSelected(p)}
                    style={[styles.plan, compact && styles.planCompact, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.rule }, on && { backgroundColor: theme.picked }]}
                    pressedStyle={{ backgroundColor: theme.raised }}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on }}
                    accessibilityLabel={`${title}, ${line}`}
                  >
                    <Radio theme={theme} on={on} />
                    <View style={{ flex: 1 }}>
                      <Text style={[type.strong, { color: theme.ink }]}>{title}</Text>
                      <Text style={[type.small, { color: theme.inkSoft }, tabular]}>{line}</Text>
                    </View>
                    <Text style={[type.strong, { color: theme.ink }, tabular]}>{p.product.priceString}</Text>
                  </Tap>
                );
              })}
            </View>
          )}
        </ScrollView>

        <View style={[styles.bottom, { borderTopColor: theme.edge, paddingBottom: Math.max(insets.bottom, space.m) }]}>
          {/* The button says Continue, never Subscribe. */}
          <InkButton theme={theme} label={purchasing ? t.paywall.oneMoment : t.common.continue} onPress={buy} disabled={purchasing || !selected || loading} />
          {selected && trialLabel(selected, trialEligible) ? (
            <View style={styles.checkLine}>
              <Glyph name="check" size={18} color={theme.ink} weight={2.2} />
              <Text style={[type.strong, { color: theme.ink }]}>{t.paywall.noPayment}</Text>
            </View>
          ) : null}
          {/*
            App Review guideline 3.1.2(c): title, length, price and functional
            Terms of Use (EULA) + Privacy Policy links live in the app itself,
            visible without scrolling and rendered even with no products.
          */}
          <Text style={[styles.legalText, { color: theme.inkFaint }]}>Signature Maker Pro. {disclosure}</Text>
          <View style={styles.legalLinks}>
            <Text style={[styles.legalLink, { color: theme.inkSoft }]} onPress={onRestore} accessibilityRole="button">
              {restoring ? t.purchase.restoring : t.purchase.restore}
            </Text>
            <Text style={[styles.legalLink, { color: theme.inkSoft }]} onPress={() => Linking.openURL(TERMS_URL)} accessibilityRole="link">
              {t.paywall.terms}
            </Text>
            <Text style={[styles.legalLink, { color: theme.inkSoft }]} onPress={() => Linking.openURL(privacyUrl)} accessibilityRole="link">
              {t.paywall.privacy}
            </Text>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function Radio({ theme, on }: { theme: Theme; on: boolean }) {
  return (
    <View style={[styles.radio, { borderColor: on ? theme.ink : theme.inkFaint }]}>
      {on && <View style={[styles.radioDot, { backgroundColor: theme.ink }]} />}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { paddingBottom: space.xl },
  closeRow: { alignItems: 'flex-end', paddingHorizontal: space.s, paddingTop: space.xs },
  mine: { flexDirection: 'row', alignItems: 'center', gap: space.m },
  minePaper: { width: 172, height: 60, borderRadius: radius.small, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  pad: { paddingHorizontal: space.xl },
  line: { marginTop: space.s },
  plans: { marginTop: space.xl, marginHorizontal: space.l, borderRadius: radius.large, borderWidth: 1, overflow: 'hidden' },
  plan: { flexDirection: 'row', alignItems: 'center', gap: space.m, minHeight: 64, paddingHorizontal: space.l, paddingVertical: space.m },
  planCompact: { minHeight: 60, paddingVertical: space.s },
  radio: { width: 24, height: 24, borderRadius: radius.round, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  radioDot: { width: 12, height: 12, borderRadius: radius.round },
  unavailable: { textAlign: 'center', marginVertical: space.xl, paddingHorizontal: space.xl },
  bottom: { borderTopWidth: 1, paddingHorizontal: space.l, paddingTop: space.m, gap: space.s },
  checkLine: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.s },
  legalText: { fontSize: 11, lineHeight: 15, textAlign: 'center' },
  legalLinks: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: space.m },
  legalLink: { fontSize: 12, fontWeight: '600', textDecorationLine: 'underline', paddingVertical: space.xs },
});

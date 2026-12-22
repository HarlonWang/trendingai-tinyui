import { Box, Button, Column, effect, For, HostError, Icon, Loading, observable, pageVisible, RadioButton, resource, Row, Show, signal, Spacer, Text, untrack } from "tinyui-core";
import { cached, events, i18n, linking, session, storage, ui } from "tinyui-native";
import bolt from "@material-symbols/svg-400/outlined/bolt.svg";
import brush from "@material-symbols/svg-400/outlined/brush.svg";
import checkCircle from "@material-symbols/svg-400/outlined/check_circle.svg";
import mic from "@material-symbols/svg-400/outlined/mic.svg";
import starShine from "@material-symbols/svg-400/outlined/star_shine.svg";
import travelExplore from "@material-symbols/svg-400/outlined/travel_explore.svg";
import { apiFailed, checkoutStep } from "../analytics.ts";
import { available, checkout, isPro, paywall, pick, prices, storeOffer, storePurchase, storeRestore, type Plan, type StoreOffer } from "../api.ts";

/** Keys of the server's benefit rows (lib/pro-paywall.js); an unknown key gets the generic check, so new rows need no release. */
const BENEFIT_ICONS: Record<string, string> = { quota: bolt, models: starShine, voice: mic, image_generation: brush, search: travelExplore };

/**
 * Webhook-backed entitlement lands after the purchase; asked again at these delays. Dense at first: a store's webhook
 * is usually there within a second or two, and every gap is time a paying user spends looking at an unchanged page.
 */
const PRO_RETRIES_MS = [0, 1500, 3000, 4500, 6000, 7500, 9000, 12000, 15000];

/**
 * The paywall. Every string is the server's `pro_paywall` first, the package's own as the fallback; no price is ever
 * hard-coded; GitHub Sponsors is never offered here (TrendingAI CLAUDE.md, SubscriptionScreen).
 *
 * Two ways to pay, chosen by the build and not by the user: a build that bills through a store (Google Play; the
 * host's `trendingai.store.*`) shows the store's prices and runs its purchase sheet, and never shows a Paddle link;
 * every other build opens Paddle's checkout outside the App.
 *
 * Buying through a store never asks for a sign-in (App Store 5.1.1(v)): the host files the purchase under a guest
 * account, and signing in is offered below the button for the sake of other devices. Paddle still needs an account first.
 */
export default function Subscription() {
    const t = i18n.t;
    const [remote] = cached("paywall.v1", paywall);
    /** `guest`: there is a guest account, so `/api/me` can be asked although `session` says logged out. */
    const state = observable({ plan: "annual" as Plan, checkingOut: false, restoring: false, confirming: false, guest: false });
    // the store is asked first: when the build has one, Paddle's prices are not what the user will be charged
    const [priced, priceActions] = resource(async (): Promise<StoreOffer> => {
        let offer: StoreOffer;
        // not knowing is not the same as "no store": a store build must never fall back to Paddle's checkout
        try { offer = await storeOffer(); } catch (e) { failed("store/plans", e); return { store: null, unresolved: true }; }
        if (offer.guest) state.guest = true;
        if (offer.store) return offer;
        return { store: null, ...(await prices().catch((e: unknown) => { failed("billing/prices", e); return {}; })) };
    });
    const [pro, setPro] = signal(storage.get<boolean>("pro.v1") ?? false);
    let awaitingPurchase = false;
    /**
     * A store said the purchase went through and the server has not said Pro yet. The button stays busy for that
     * stretch instead of going back to selling what was just bought; it ends with Pro or with the last ask.
     */
    function confirmPurchase() {
        awaitingPurchase = true;
        state.confirming = true;
        // the purchase was filed under some account; not signed in means it is a guest's
        if (!session.state().loggedIn) state.guest = true;
        refreshPro();
    }
    /** Bumped by every refresh and by logout: a late answer to an older one is dropped. */
    let generation = 0;

    const text = (remoteText: string | undefined, key: Parameters<typeof t>[0]) => remoteText ?? t(key);
    const copy = () => remote() ?? null;
    const loc = () => i18n.locale();
    const store = () => priced()?.store ?? null;
    const storeCopy = () => (store() === "play_store" ? copy()?.play_store : store() === "app_store" ? copy()?.app_store : null) ?? null;

    function refreshPro() {
        const mine = ++generation;
        // each ask is timed from the first, and a failed one does not end the series
        const delays = awaitingPurchase ? PRO_RETRIES_MS : [0];
        delays.forEach((at, index) => {
            const last = index === delays.length - 1;
            setTimeout(() => {
                if (mine !== generation) return;
                isPro().then((p) => {
                    if (mine !== generation) return;
                    setPro(p);
                    storage.set("pro.v1", p);
                    if (p) { awaitingPurchase = false; generation++; }
                    if (p || last) state.confirming = false;
                }, (e: unknown) => {
                    failed("me", e);
                    if (last && mine === generation) state.confirming = false;
                });
            }, at);
        });
    }
    effect(() => {
        const loggedIn = session.state().loggedIn;
        // signing in ends the guest account, and signing out later does not bring it back
        // an ask still in flight was the guest's: its answer must not land on the account just signed in to
        if (loggedIn) untrack(() => { if (state.guest) { state.guest = false; generation++; } });
        else if (!state.guest) {
            // whether there is a guest account is the host's answer: what is on screen stands until it comes
            if (!priced()) return;
            untrack(() => { generation++; state.confirming = false; setPro(false); storage.set("pro.v1", false); });
            return;
        }
        if (pageVisible()) untrack(refreshPro);
    });

    function selectPlan(plan: Plan) {
        // the plan being bought is the one on screen: no switching while its checkout is running
        if (state.plan === plan || state.checkingOut || state.confirming) return;
        checkoutStep("plan_selected", plan, store());
        state.plan = plan;
    }

    async function onCta() {
        if (state.checkingOut || state.restoring || state.confirming) return;
        state.checkingOut = true;
        const plan = state.plan;
        // which way to pay is the host's answer: wait for it (or ask again) before choosing, and sell nothing without it
        let offer = priced();
        if (!offer || offer.unresolved) offer = await priceActions.refetch().catch(() => undefined);
        if (!offer || offer.unresolved) {
            void ui.toast(text(pick(copy()?.checkout_failed, loc()), "subscription.checkoutFailed"));
            state.checkingOut = false;
            return;
        }
        const via = offer.store;
        // Paddle's subscription hangs on app_users.user_id, so that way needs an account first
        if (!via && !session.state().loggedIn) {
            state.checkingOut = false;
            void session.signIn("paywall");
            return;
        }
        if (via) {
            try {
                // the store could not be reached when the page opened: ask once more before giving up
                if (!available(priced()) && !available(await priceActions.refetch().catch(() => undefined))) {
                    // nothing was sold, so there is nothing to confirm with the server
                    void ui.toast(storeText("purchase_failed", "subscription.store.purchaseFailed"));
                    return;
                }
                checkoutStep("opened", plan, via);
                const result = await storePurchase(plan);
                // the entitlement is the server's, written by a webhook that may trail the purchase by seconds
                if (result === "success") confirmPurchase();
                else if (result === "failed") void ui.toast(storeText("purchase_failed", "subscription.store.purchaseFailed"));
            } catch (e) {
                failed("store/purchase", e);
                void ui.toast(storeText("purchase_failed", "subscription.store.purchaseFailed"));
                // the answer was lost, not necessarily the purchase: let the server say
                confirmPurchase();
            } finally {
                state.checkingOut = false;
            }
            return;
        }
        try {
            await linking.openUrl(await checkout(plan));
            checkoutStep("opened", plan, null);
            // the App starts reconciling on its return to the foreground; this page asks again when it is visible
            events.emit("trendingai.checkout.opened", { plan });
            awaitingPurchase = true;
        } catch (e) {
            failed("billing/checkout", e);
            void ui.toast(text(pick(copy()?.checkout_failed, loc()), "subscription.checkoutFailed"));
        } finally {
            state.checkingOut = false;
        }
    }

    const storeText = (key: "refund_note" | "disclosure" | "restore" | "restore_none" | "restore_done" | "purchase_failed" | "sign_in_hint", fallback: Parameters<typeof t>[0]) =>
        text(pick(storeCopy()?.[key], loc()), fallback);

    const openLegal = (page: "terms" | "privacy") => void linking.openUrl(`https://trendingai.cn/${loc().startsWith("zh") ? "zh/" : ""}${page}/`);

    async function onRestore() {
        if (state.restoring || state.checkingOut) return;
        state.restoring = true;
        try {
            const restored = await storeRestore();
            if (restored) confirmPurchase();
            void ui.toast(restored ? storeText("restore_done", "subscription.store.restoreDone")
                : restored === false ? storeText("restore_none", "subscription.store.restoreNone")
                : storeText("purchase_failed", "subscription.store.purchaseFailed"));
        } catch (e) {
            failed("store/restore", e);
            void ui.toast(storeText("purchase_failed", "subscription.store.purchaseFailed"));
        } finally {
            state.restoring = false;
        }
    }

    const benefits = () => (copy()?.benefits ?? []).flatMap((row) => {
        const line = pick(row.text, loc());
        return line ? [{ icon: BENEFIT_ICONS[row.icon ?? ""] ?? checkCircle, text: line }] : [];
    });
    const ctaText = () => {
        const cta = copy()?.cta;
        const offer = priced();
        if (offer && !offer.store && !offer.unresolved && !session.state().loggedIn) return text(pick(cta?.sign_in, loc()), "subscription.cta.signIn");
        return available(offer) ? text(pick(cta?.subscribe, loc()), "subscription.cta.subscribe") : text(pick(cta?.view_price, loc()), "subscription.cta.viewPrice");
    };
    const badge = () => {
        const percent = priced()?.annual_savings_percent;
        return percent == null ? undefined : t("subscription.savings", { percent: `${percent}%` });
    };

    return (
        <Column width="fill" height="fill" scroll paddingHorizontal={16}>
            <Spacer height={8} />
            <Text text={text(pick(copy()?.title, loc()), "subscription.title")} style="headlineMedium" align="center" width="fill" />
            <Spacer height={8} />
            <Text text={text(pick(copy()?.subtitle, loc()), "subscription.intro")} style="bodyMedium" color="onSurfaceVariant" align="center" width="fill" />

            <Spacer height={24} />
            <Show when={benefits().length > 0} fallback={() => <Text text={t("subscription.benefitsFallback")} style="bodyLarge" align="center" width="fill" />}>
                {() => (
                    <Column gap={16}>
                        <For each={benefits()} key={(b) => b.text}>
                            {(b) => (
                                <Row align="center" gap={16}>
                                    <Icon icon={b().icon} tint="primary" />
                                    <Text text={b().text} style="bodyLarge" />
                                </Row>
                            )}
                        </For>
                    </Column>
                )}
            </Show>

            <Spacer height={24} />
            <Show when={!priceActions.loading()} fallback={() => <Box width="fill" paddingVertical={24} align="center"><Loading /></Box>}>
                {() => (
                    <Column gap={8}>
                        <PlanCard title={t("subscription.plan.annual")} unit={t("subscription.plan.annualUnit")} price={priced()?.annual?.formatted}
                            badge={badge()} selected={state.plan === "annual"} onClick={() => selectPlan("annual")} />
                        <PlanCard title={t("subscription.plan.monthly")} unit={t("subscription.plan.monthlyUnit")} price={priced()?.monthly?.formatted}
                            badge={undefined} selected={state.plan === "monthly"} onClick={() => selectPlan("monthly")} />
                    </Column>
                )}
            </Show>

            <Spacer height={16} />
            {/* a Pro user reaching this page (deep link, back stack) is not sold to */}
            <Show when={pro()} fallback={() => (
                <Button width="fill" enabled={!state.checkingOut && !state.restoring && !state.confirming} onClick={() => void onCta()} text={ctaText()}>
                    <Show when={state.checkingOut || state.confirming}>{() => <Loading color="onPrimary" />}</Show>
                </Button>
            )}>
                {() => <Text text={text(pick(copy()?.already_pro, loc()), "subscription.alreadyPro")} style="bodyMedium" color="onSurfaceVariant" />}
            </Show>

            <Spacer height={12} />
            {/* a store handles its own refunds: the 14-day promise is Paddle's and is never shown beside a store's button.
                Until the store has answered nobody knows which checkout this is (a first billing connection takes seconds), so no promise is shown yet */}
            <Show when={store()} fallback={() => (
                // a fallback is exactly one node, so the conditional line sits inside a Column
                <Column>
                    <Show when={priced() && !priced()?.unresolved}>
                        {() => <Text text={text(pick(copy()?.refund_note, loc()), "subscription.refundNote")} style="bodySmall" color="onSurfaceVariant" />}
                    </Show>
                </Column>
            )}>
                {() => (
                    <Column gap={8}>
                        <Text text={storeText("disclosure", "subscription.store.disclosure")} style="bodySmall" color="onSurfaceVariant" />
                        <Text text={storeText("refund_note", "subscription.store.refundNote")} style="bodySmall" color="onSurfaceVariant" />
                        <Show when={!session.state().loggedIn}>
                            {() => (
                                <Column>
                                    <Text text={storeText("sign_in_hint", "subscription.store.signInHint")} style="bodySmall" color="onSurfaceVariant" />
                                    <Button variant="text" enabled={!state.checkingOut && !state.confirming && !state.restoring} onClick={() => void session.signIn("paywall")} text={t("subscription.store.signIn")} />
                                </Column>
                            )}
                        </Show>
                        {/* a Pro user has nothing to restore */}
                        <Show when={!pro()}>
                            {() => <Button variant="text" enabled={!state.restoring && !state.confirming} onClick={() => void onRestore()} text={storeText("restore", "subscription.store.restore")} />}
                        </Show>
                        {/* both links must sit where a subscription is sold (App Store 3.1.2) */}
                        <Row gap={8}>
                            <Button variant="text" onClick={() => openLegal("terms")} text={t("subscription.terms")} />
                            <Button variant="text" onClick={() => openLegal("privacy")} text={t("subscription.privacy")} />
                        </Row>
                    </Column>
                )}
            </Show>
            <Spacer height={24} />
        </Column>
    );
}

function failed(endpoint: string, e: unknown) {
    apiFailed(endpoint, e instanceof HostError && e.status !== undefined ? e.status : -1);
}

interface PlanCardProps {
    title: string;
    unit: string;
    price: string | undefined;
    badge: string | undefined;
    selected: boolean;
    onClick: () => void;
}

/** Annual is preselected and carries the savings badge — all there is of "annual first"; monthly sits beside it, never folded. */
function PlanCard(p: PlanCardProps) {
    return (
        <Row
            width="fill"
            align="center"
            padding={12}
            cornerRadius={12}
            background={p.selected ? "secondaryContainer" : "surfaceContainer"}
            borderWidth={p.selected ? 2 : 0}
            borderColor="primary"
            role="radio"
            selected={p.selected}
            onClick={() => p.onClick()}
        >
            <RadioButton selected={p.selected} />
            <Column weight={1}>
                <Row align="center" gap={8}>
                    <Text text={p.title} style="titleSmall" />
                    <Show when={p.badge}>
                        {() => (
                            <Box background="primary" cornerRadius={4} paddingHorizontal={6} paddingVertical={2}>
                                <Text text={p.badge ?? ""} style="labelSmall" color="onPrimary" />
                            </Box>
                        )}
                    </Show>
                </Row>
                {/* no price, no line: better no number than one that may be wrong */}
                <Show when={p.price}>{() => <Text text={`${p.price} · ${p.unit}`} style="bodyMedium" color="onSurfaceVariant" />}</Show>
            </Column>
        </Row>
    );
}

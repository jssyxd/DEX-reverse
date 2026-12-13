/**
 * Check that the fitted thresholds hold on wallets the fit never saw.
 *
 * A fit on a small set can always look good, because the search has
 * enough freedom to find a cut that suits the wallets it was shown. The
 * honest number comes from wallets the search did not see, so the set is
 * split and the fit is run on one part and judged on the other.
 */
import { balancedAccuracy, evaluateClassifier, handSetThresholds } from "./evaluate";
import { optimiseThresholds } from "./optimise";
import type { EvaluatedWallet, Thresholds } from "./evaluate";

/**
 * The score of a set of thresholds on wallets the fit did not see.
 */
export function scoreOn(
  wallets: EvaluatedWallet[],
  thresholds: Thresholds,
): { balanced: number; accuracy: number; judged: number } {
  const evaluation = evaluateClassifier(wallets, thresholds);
  return {
    balanced: balancedAccuracy(wallets, thresholds),
    accuracy: evaluation.accuracy,
    judged: wallets.length - evaluation.insufficient,
  };
}

/**
 * Split the set into folds, fit on all but one, and judge on the one.
 *
 * The number that comes out is what the thresholds are worth on wallets
 * they were not chosen for.
 */
export function crossValidate(
  wallets: EvaluatedWallet[],
  folds = 4,
): Array<{ heldOut: number; balanced: number; shippedBalanced: number; judged: number }> {
  const judged = wallets.filter((wallet) => wallet.features.tradeCount >= 12);
  const results: Array<{
    heldOut: number;
    balanced: number;
    shippedBalanced: number;
    judged: number;
  }> = [];

  for (let fold = 0; fold < folds; fold++) {
    const held = judged.filter((_, index) => index % folds === fold);
    const rest = judged.filter((_, index) => index % folds !== fold);
    if (held.length === 0 || rest.length === 0) continue;

    const { thresholds } = optimiseThresholds(rest);
    const onHeld = scoreOn(held, thresholds);
    const shipped = scoreOn(held, handSetThresholds());
    results.push({
      heldOut: held.length,
      balanced: onHeld.balanced,
      shippedBalanced: shipped.balanced,
      judged: onHeld.judged,
    });
  }

  return results;
}

/**
 * The mean of the held-out scores, and the mean of the shipped
 * thresholds on the same wallets.
 *
 * A fitted threshold that does not beat the shipped one on wallets it was
 * not chosen for has not earned its place.
 */
export function summarise(results: Array<{
  balanced: number;
  shippedBalanced: number;
}>): { fitted: number; shipped: number; improvement: number } {
  if (results.length === 0) return { fitted: 0, shipped: 0, improvement: 0 };
  const fitted = results.reduce((sum, result) => sum + result.balanced, 0) / results.length;
  const shipped =
    results.reduce((sum, result) => sum + result.shippedBalanced, 0) / results.length;
  return { fitted, shipped, improvement: fitted - shipped };
}

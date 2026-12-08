/**
 * Typed errors for the settings API's HTTP mapping.
 *
 * `statusFor` (settings-endpoint.ts) used to classify errors by matching
 * message text — stable enough until a message drifted and a refused write
 * answered 504, telling the client to retry a request that can never succeed
 * (#240). The classes below carry the classification at the THROW site, where
 * the intent is known, so the router never has to guess from prose.
 *
 * Plain `Error` stays the default and maps to 400 (the client's request was
 * wrong) — that is the correct answer for the bulk of validation throws.
 */

/**
 * The local environment is broken: a config file exists but cannot be read or
 * parsed, or a write was refused to protect it. Not the client's fault —
 * answer 500 so operators see it instead of the client silently retrying.
 */
export class BrokenConfigError extends Error {}

/**
 * A remote upstream failed: the coding-plan reset API, a release manifest, a
 * dist download. Answer 502 — retrying LATER may work, retrying the identical
 * request immediately will not.
 */
export class UpstreamError extends Error {}

export type SignInRequiredCode = "coding_plan_zcode_jwt_required" | "coding_plan_maas_jwt_required";

/**
 * A sign-in the request needs is absent from this machine's credential store
 * — the desktop app's, which a headless process only reads. `code` is the
 * stable identity a client matches; the message is the user's cue, because
 * only the user can fix it: sign in again in the ZCode app.
 *
 * Observed 2026-12-07: the store had lost every login (it was overwritten with
 * a test fixture), and every reset-card call answered the bare code
 * `coding_plan_zcode_jwt_required` — a feature that read as broken, with
 * nothing to act on.
 */
export class SignInRequiredError extends Error {
  constructor(
    readonly code: SignInRequiredCode,
    /** The family whose plan sign-in is missing (`coding_plan_maas_jwt_required`). */
    family = "",
  ) {
    super(
      code === "coding_plan_zcode_jwt_required"
        ? "not signed in to ZCode on this machine — the credential store holds no ZCode login; " +
            "open the ZCode app, sign in again, then reopen this page"
        : `not signed in to the ${family} Coding Plan on this machine — open the ZCode app, ` +
            "sign in to the plan, then reopen this page",
    );
    this.name = "SignInRequiredError";
  }
}

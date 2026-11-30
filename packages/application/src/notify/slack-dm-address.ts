/**
 * Where a `slack-dm` notification goes for one person (S-31.4, TD-039 decision 4): the person's
 * linked `user_identities` row with `provider = 'slack'` — **and nothing else**. There is no lookup
 * by email: `users.lookupByEmail` would answer whoever in the workspace holds that address, and an
 * invitee types their own address (BD-036's reason for a verified email).
 *
 * A person with no such row is `skipped: no_address` — not a failure, and not a send to anyone
 * else. Their settings say how to link one (an administrator states it under *Settings → Linked
 * accounts*; the self-service link codes cover Jira and GitLab only).
 *
 * The rows a person may have are read by the caller; this is the choice among them, pure, so the
 * admin's *Send test* (S-31.4) and the `notify_personal` duty (S-31.5) choose the same way:
 *
 *  - only `kind = 'person'` rows — a `machine` row acts for nobody (migration 0045);
 *  - only a Slack **user** id (`U…`/`W…`), the one shape `chat.postMessage` opens a DM with;
 *  - of several, the **oldest** link, then the smallest id — deterministic, so two sends never pick
 *    two different accounts.
 */

/** One linked account, as the caller read it. */
export interface LinkedSlackIdentity {
  readonly provider: string;
  readonly externalId: string;
  readonly kind: 'person' | 'machine';
  /** ISO-8601. */
  readonly createdAt: string;
}

export type PersonalAddress =
  | { readonly kind: 'address'; readonly recipient: string }
  | { readonly kind: 'skipped'; readonly reason: 'no_address' };

const SLACK_USER_ID = /^[UW][A-Z0-9]{2,32}$/;

export const slackDmRecipientOf = (identities: readonly LinkedSlackIdentity[]): PersonalAddress => {
  const usable = identities
    .filter(
      (identity) =>
        identity.provider === 'slack' &&
        identity.kind === 'person' &&
        SLACK_USER_ID.test(identity.externalId),
    )
    .toSorted((left, right) =>
      left.createdAt === right.createdAt
        ? left.externalId < right.externalId
          ? -1
          : left.externalId > right.externalId
            ? 1
            : 0
        : left.createdAt < right.createdAt
          ? -1
          : 1,
    );
  const chosen = usable[0];
  return chosen === undefined
    ? { kind: 'skipped', reason: 'no_address' }
    : { kind: 'address', recipient: chosen.externalId };
};

/** What a person with no linked Slack account is told — the what, the why and the next step. */
export const SLACK_DM_NO_ADDRESS_DETAIL =
  'No Slack account is linked to you, so a Slack direct message has nobody to go to. An administrator links it under Settings → Linked accounts with your Slack member id (in Slack: your profile → ⋯ → Copy member ID).';

# Membership renewal and account status

## Goal

Keep member accounts across semesters and track their membership with four statuses. When an administrator starts a new term, classify members using their verified payments, notify those who need to renew, and activate their accounts when payment is confirmed.

## Membership statuses

- **Pending payment** — a new user has confirmed their email but has not completed their first membership payment.
- **Active** — a verified payment covers the current term.
- **Renewal required** — a previous member needs to pay for the new term and is within the renewal period.
- **Inactive** — a previous member has not renewed by the deadline. They can sign in to renew.

Store the term for which the status was calculated. A status from a previous term must not grant access after the current term changes.

## Membership coverage

Use the existing `membership_payments` rows and their linked `transactions` to determine coverage. The purchase term and plan determine the semesters covered, and the linked transaction must be paid. The user's signup term does not determine membership coverage.

- A single-term purchase covers its purchase term.
- An autumn two-term purchase covers that autumn and the following spring of the same academic year.
- Spring membership is sold as a single-term plan. Enforce this in both the interface and checkout backend.
- Evaluate the relevant terms and years for each member. An older two-term purchase must not cover a later academic year.
- Check a member's purchases together so an old single-term purchase does not trigger a renewal notice if another paid purchase covers the new term.

Existing spring two-term purchases need a board decision before their coverage can be determined automatically. Keep affected accounts protected and flag them for review.

## Term change and renewal

1. Make the administrator's term change atomic so exactly one term becomes current. Validate the term and prevent overlapping term changes.
2. At the term change, calculate each existing member's coverage for the new term. Keep covered members active and mark members who need to renew as renewal required.
3. Send renewal notices to members who need them. Record the target term, delivery outcome and deadline so processing can be resumed safely and duplicate notices are avoided. Members already covered do not need an email.
4. Give members 14 days to renew, starting when renewal is open and their notice is accepted for delivery. Send a reminder three days before the deadline. Keep failed or bounced notices visible for review and pause deadlines if renewal closes.
5. After the deadline, mark members who have not renewed inactive. Check for paid or still-processing payments before changing their status. Keep their accounts so they can sign in and renew later.
6. On verified payment, update the member's status to active and stop pending reminders. Handle repeated payment notifications and payment arriving while a term transition is running.

Term processing and the deadline check must be repeatable and recoverable after partial failure. Provide a way to preview the classification and identify accounts needing review before starting a term, including an initial run for a term that is already current.

## Access and payment flow

- Use one authoritative current membership status consistently in the membership gate, checkout, event eligibility and pricing, and admin dashboard. Enforce member-only operations server-side as well as in the interface.
- Allow users who need to renew or are inactive to sign in, reset their password, renew and sign out. Recheck status for existing sessions when access is evaluated.
- Recheck coverage before charging so a member already covered by an autumn two-term purchase cannot pay again for spring.
- Keep the new-signup cancellation flow for now, subject to confirmation. Abandoning a renewal must keep the returning member's account.
- Account for refunded, duplicate, delayed and processing payments. Payment records remain the source for calculating coverage, and status updates must remain consistent with them.

## Privacy and retention

Keeping accounts inactive allows later renewal, but LUMS needs to decide and document an appropriate retention period and the purpose for retaining each kind of personal data. Review the existing signup notice, which says data is stored for one year from the start of membership. Review access controls and the treatment of membership information given the association's nature.

The current account deletion rules also affect linked payment and event records. Agree which financial and event records need separate retention before designing or enabling any deletion process. The board may review inactive accounts manually once the retention policy is agreed.

## Verification

- Preview existing member classifications in the development database without changing records or sending emails. Verify the deployed schema and policies before implementation.
- Test new signup, cancellation, single-term and two-term purchases, spring renewal, late renewal, inactive reactivation and the board's view.
- Test that HT26 two-term covers VT27 but not VT28, and that HT27 single-term does not cover VT28. Confirm current-term and linked payment status are considered.
- Test term changes with existing sessions, retries, concurrent payment confirmation, failed notices, closed renewal, processing payments, refunds and duplicate webhook deliveries.
- Check that member-only access and prices, checkout, membership pages and admin reporting agree on status.
- Run a read-only preview and test using development accounts and a test mailbox before enabling real notices.

## Open decisions

- Confirm whether cancelling a new signup should continue to delete that account.
- Decide how existing spring two-term purchases should be handled.
- Agree inactive-account retention periods and financial and event record retention.
- Choose an email provider and agree notice wording and timing.

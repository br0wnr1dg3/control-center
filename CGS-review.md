# CGC Tech Support • Daily review

Open the [shared Linear board](https://linear.app/the-residence/team/CGS/all). Start with the owner and next step at the top of each issue. Keep new decisions in the Tech Support comment thread so the next reviewer can see them.

| Pacific time | Reviewer | Check |
| --- | --- | --- |
| 8 AM | Waqqas | New requests, drafts and blocked senders |
| 11 AM | Waqqas | Testing, outstanding work and customer replies |
| 5 PM | Chris | Engineering approvals, email approvals and unresolved requests |

Support email reminders appear in Slack at the three weekday check-ins above, and only if a support email needs attention. **Review and send** links to unsent drafts in AgentMail. **Needs your input** lists emails the agent could not classify or has a question about. Open the ticket number to respond in Linear. Keep checking the board for testing, engineering approvals and other work even when Slack is quiet.

After the 6 PM Pacific weekday PR sweep, the same channel gets one staging report. Check **Needs intervention** for blockers and PRs still awaiting a decision. **Checks in progress** can wait. **Merged** means the change reached staging. Verify production separately before telling a customer it is live.

## What does the ticket need?

1. **Missing information?** Ask a question under the latest Tech Support comment. Use **Investigate** for a fresh read-only check. An unverified requester needs a verified message from an approved address before the runner can act.
2. **Work required?** Review linked tickets and pull requests. Chris can reply **Approve CGC-123** or **Decline CGC-123** using the actual number shown for a pending proposal. Approval queues engineering. A merge, production change or customer email needs its own decision. Manual work should have an owner and a checkable outcome.
3. **Ready to test?** Move the ticket to **Testing**. Record what you tested, where and the result in the thread. An open PR may need its own preview. Confirm release separately.
4. **Customer update needed?** Reply **Draft an email** with what to communicate. Check every recipient and the exact wording. Only Chris can reply **Approve** to release the current email preview within 24 hours. To revise it, request another draft. If sending is uncertain, check Sent before doing anything else.
5. **Ready to close?** Confirm the agreed work, any manual steps and any promised response are complete. Choose **Resolved**. If no work or reply is required, choose **No action**. Neither sends an email. Optional improvements can be reviewed separately.

## Reading the board

| Stage | What to do |
| --- | --- |
| New | Check that the runner picks up the request. |
| Needs review | Read the specific decision and owner. Includes drafts and blocked senders. |
| In progress | Follow the linked work. Ask for an update if stalled. |
| Testing | Verify and record a result. |
| Waiting on customer | A verified customer reply can resume work. |
| Resolved | No action unless the customer writes back. |
| On hold | Paused even when mail arrives. Reply Investigate to resume. |
| No action | Filed without a reply. |

Older Linear menus may show Needs decision, In development, In testing and Waiting on client for the corresponding stages. A status move never authorizes an engineering task, data change or email. For approvals use a new, unedited reply on the current Tech Support thread. Top-level notes are not commands.

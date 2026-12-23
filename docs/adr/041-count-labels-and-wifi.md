# ADR-041 · Printed pack details and one-time count transfer

**Proposed** for the opening stock and stock adjustment workflows. Extends [ADR-019](019-phone-count.md) using the existing [Windows LAN hub](027-lan-sync.md).

## Decision

An ordinary retail barcode can identify a product. For an ordinary carton, take the batch and expiry from the physical print. Never copy them from another lot, assume all packs share them, or substitute a manufacturing date. Preserve optional GS1 support. Keep the current typing and file workflows available.

* Use the shared local PaddleOCR reader and a separate, constrained English Vosk recognizer in the web and desktop UI. Run the readers only when requested. A failed or ambiguous field is a reason to check the original pack. Require a deliberate comparison before the pair can enter a form.
* Recognise one count at a time with the same local English model. Resolve each named unit against the selected catalogue product. Convert mixed counts to base units using its recorded multipliers. Keep the pack and loose split for adjustments where possible. Reject unknown or ambiguous conversions. A clean new phone lot may be saved to the local section when the counter explicitly chooses **Speak quantity & add**. All ledger actions retain their usual review.
* Keep the chosen product, unit and pack quantity attached to pack-first receipt lines. Changing the unit invalidates quantities, costs and approvals. Existing invoice validation, stock adjustment permissions and owner review still apply.
* Only the opening count uses the phone file exchange. A current stocktake uses the adjustment workflow in Products. Opening stock is additive and is never assumed to represent an adjustment.
* Offer one direct transfer when the Windows LAN hub is running. The till displays a two-minute, single-use invitation for either a redacted catalogue or one count file. The QR contains only local transport coordinates, a certificate fingerprint, direction and a fresh random capability. Show it only to the intended operator. The phone operator must scan the actual till screen and confirm the direction before transfer. A copied, unexpired QR can be used by a nearby person who has it. Do not send screenshots of these codes.
* Use the existing WebRTC data channel and size-bounded framing. The request name under the reserved .invalid domain is local to the channel. The first request fixes the connection's role. A count connection cannot receive ledger notifications, send another request or use the cloud proxy. The PC validates the session, direction and capability, consumes it before asynchronous work and cancels outstanding invitations on lock, close or hub stop. No till account, sync key, price list or customer data goes into the QR or catalogue.
* Limit the file to 3 MiB. Keep the same schema, line identities, duplicate protection and PC review as a manually supplied file. The counter may have entered acquisition costs in the returning count. The phone retains its draft. A transfer response means the PC opened the file for review. Only the owner's normal import commits accepted lines. If interrupted, check the PC first, then repeat with a fresh code or use the file fallback.

## Consequences

This deliberately limits the mobile transfer to the existing file boundary. Continuous background synchronization, concurrent editing of a shelf, a durable remote inbox, automatic posting acknowledgements and whole-order speech are outside this change. Do not treat a sent section as posted. Confirm the import on the PC before removing a section.

The web build prepares additional local assets using Python 3 and digest-checked downloads. The speech assets add about 44 MiB to the bundled application. Phone storage, offline reload, camera clarity, accent accuracy, memory and PC firewall behaviour require real-device checks. See the [pilot procedure](../offline-label-capture.md).

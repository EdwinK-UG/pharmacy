# Read a carton in DawaTill

Use **Receive** for a delivery, **Products → Count** for a routine stock check and **Count opening stock** only when introducing stock into the books. An opening count adds stock. If a SQL import already established balances, use a routine count to check them.

## Before the first offline shift

Open the installed app or the HTTPS web app while connected. Allow camera and microphone access when prompted. On each counting device, open a pack reader, tap **Prepare offline tools** and wait for both readers to load. Reopen offline and test the camera and all three speech fields. Browser cache eviction or clearing site data may require setup again. Check microphone and camera permissions separately. On a shared device, keep packs and patient labels out of the same photograph.

## Speak a full line before selecting a product

On a phone, load a count pack from the pharmacy PC, enter the counter and section and start counting. Tap **Prepare offline speech** once while connected. After it loads, turn the internet off. On the till the existing **Prepare offline tools** also loads this speech model.

1. Tap **Speak full line** from Phone Count, Products, an active opening section or Receive. Wait for **Listening…**.
2. Say “Paracetamol five hundred milligrams, three boxes and ten loose tablets, batch P four eight, expiry December twenty twenty eight.” Tap **Stop** within 24 seconds.
3. If several products share that name and strength, choose the correct brand and form. The other fields stay in place. The calculation uses that pack's units. With 100 tablets per box, look for **3 × 100 + 10 = 310**. With 24 tablets per box, look for **82**.
4. Compare the product, strength, total, batch and date against the carton. Check letters particularly carefully. P and B can sound alike. Correct the batch or date on the review screen or use **Repeat** to say the whole line again.
5. On the phone tap **Confirm & add** once. Check the saved line and continue. A similar batch or expired pack goes to a form first. The PC owner still reviews the opening count before importing. In Products, check the matched batch or explicitly confirm a new found batch. On Receive, check the invoice and cost per selected unit before posting. Opening stock is additive.

<img src="images/voice-full-line.png" width="360" alt="One spoken line with the selected medicine, tablet calculation, editable lot and expiry before confirmation">

The reader accepts one English line with a single numerical strength in mg, g, mcg or ml. It matches the catalogue name or generic and strength exactly. An older phone catalogue may contain only brands. Load a fresh pack to include generic names. Some local brand names are missing from the speech model. Scan or search if needed. Use the individual fields for combination strengths, concentrations and unfamiliar units. No audio is sent to the till or included in the count file.

## Speak individual fields

The same local reader also accepts one field at a time in English. Use **Speak batch** and say “Papa four eight” for P48. Say “Oscar” for O, “zero” for 0 and speak each digit separately. Use **Speak expiry**, say “October twenty twenty eight” and tap **Stop**. If the box prints a day, include it before the month. Check the displayed date. A month-only date is stored at month end. Type a correction when needed. Unreadable print goes to the pharmacist for inspection. Never borrow another box's lot.

## Speak a count

Select the product and check the pack size. Tap **Speak quantity**, wait for **Listening…**, say “three boxes and ten loose tablets” and tap **Stop**. Read back the calculation against the shelf. With 100 tablets per box the result is 3 × 100 + 10 = 310 tablets. With 24 it is 82. You can also say “twenty boxes” or “two boxes, three strips and four loose tablets” when those units are in the catalogue. Give the complete count for one lot each time. Repeating the count in an open form replaces its quantity. A missing conversion or ambiguous unit leaves the mixed quantity unchanged. Changing the counting unit after dictation clears the spoken amount and unit cost. Say the count again for the new unit.

On **Phone Count**, **Speak quantity & add** saves a new line on this phone as soon as the count is recognised. This shortcut needs a catalogue product, a valid batch, an unexpired date and a blank quantity and cost. Check the result and tap **Edit** to correct it. Possible duplicate lots, expired stock, incomplete labels, new products and edits stay in the form for review. The PC owner still reviews the section before import.

<img src="images/voice-quantity.png" width="360" alt="Phone Count saves 310 tablets for batch P48 and shows the calculation and Edit button">

## A delivery

1. Select the supplier in **Receive**. Choose **Receive by label** and scan the barcode or search for the exact medicine, strength and form. Select the actual delivery unit. If an invoice row already exists, read its label in place.
2. Frame the printed LOT or BATCH and EXP together. Take a photo. If glare hides one field, speak that field. A new photo clears both suggestions. The manufacturing date cannot stand in for EXP.
3. Compare every character with the carton, confirm and add the line. Enter the invoice number. Use **Speak quantity** and check the amount against the invoice. Enter the cost per displayed unit. For a mixed delivery the unit becomes the base unit. For an imported invoice, speak the quantity received in the selected invoice unit. The invoiced amount is preserved. Verify the line and use normal goods receipt posting. A changed pack requires fresh amounts and sell-price approval.

![Demo delivery after photo and speech](images/receive-by-label.png)

## A shelf check

Find the product in **Products** and tap **Count**. Check the entire quantity for each lot across its locations. Use **Read label** and **Find batch**. An exact match selects an existing row. A genuinely different pair needs an explicit **Use as found batch**. Investigate similar codes or mismatched dates. Leave untouched lots alone. Tap **Speak quantity** and give full packs and loose tablets in one breath. Check both fields and the total. Review the change, give the reason and follow the existing approval process. Do not enter a single shelf as the whole stock for a batch stored in several places.

![Demo stock check with boxes and loose tablets](images/count-found-batch.png)

## A new pharmacy and a phone

In **Products → Count opening stock**, use **Count with phones**. Open the counting app on the phone at `/?count=phone`. Assign one section and counter per phone. Use a count pack so an ordinary barcode identifies the product. Search by name when a pack has no code. For an unknown item, keep the exact strength, form, size and any scanned number for the owner's product review. Use the existing internal label process for a dedicated bin or unmarked pack. Check the printed label by scanning it back.

The Windows app must be the running local network hub for direct exchange. The browser demo cannot host it. On the same Wi-Fi, with the internet uplink disconnected, try both directions.

1. Choose **Share pack over Wi-Fi** on the PC and **Get pack over Wi-Fi** on the phone. Scan the PC screen and confirm. Check the number of products.
2. Enter the counter and section. Select a product, read the print, confirm the batch and expiry, then use **Speak quantity & add** when available. Keep different lots on separate lines. Check that the section survives an offline reload.
3. Open **Import a phone count → Receive over Wi-Fi** on the PC. On the phone tap **Send over Wi-Fi**, scan this new code, then confirm. The PC validates the file and opens a review. Check quantities, units, product matches, expiry, repeats and exceptions before importing.
4. Verify the owner's import result before clearing the phone. If the connection drops, inspect the PC first. Reopen the panel for a fresh invitation or share the same count by file. A lost connection must never be treated as a completed import.

Pairing codes are short lived and appear on the PC only. The phone transfers a snapshot when asked. No continuous background sync is assumed. The local link carries opening counts only. See [ADR-041](adr/041-count-labels-and-wifi.md).

## Reproduce the demo

Use the repository's Node and pnpm versions plus Python 3.9 or later. Run `pnpm install --frozen-lockfile` and `pnpm build` first. The speech preparation script uses the Python standard library and pins the Vosk runtime, English model and licences by SHA-256. A first build needs access to those downloads. Verified copies are reused under `node_modules/.cache/label-reader`.

Run `pnpm exec playwright test -c playwright.demo.config.ts -g 'offline (camera|quantity|full line)'` with Chromium installed. To try the demo manually, build with `DAWA_ENV=demo pnpm --filter @dawa/web build` and serve with `pnpm --filter @dawa/web exec vite preview`. Open `/?desk=receive` on localhost and complete the normal demo setup. Search **Aceclo Sera** and choose **Box (100)**. **Read sample photo** leaves the expiry blank. **Try sample speech · expiry** supplies October 2028. The stock check example leaves the batch blank instead. Fixtures are two synthetic carton images and seven synthetic English clips generated with Piper Alba and Ryan, included only in demo builds. They go through the local readers. No recognition results come from the example captions.

For the phone example open `/?count=phone` on a fresh demo profile, tap **Load demo catalogue · tablets**, enter a name and section and start counting. For the one-step example, use **Prepare offline speech**, disconnect, then **Try example**. Review Paracetamol and confirm. To test individual fields instead, select **Sample tablets**. Under **Read label**, prepare both readers before disconnecting. Use **Read sample photo** and **Try sample speech · batch**, check P48 and 12/2028 against the sample, then apply. Use the microphone or **Try sample & add**. Verify that one 310-tablet line remains after an offline reload.

Field acceptance still needs physical Android and Windows hardware, noisy speech, glossy or stamped print, limited storage, firewall prompts, access-point isolation and a real interruption during transfer. Do not infer pharmacy accuracy, memory use or latency from the examples.

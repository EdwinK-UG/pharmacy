# Record scripted Voice sale evaluation clips

Use staff volunteers who have signed consent to record scripted speech. Explain the purpose,
who can listen, how clips are stored, whether future cloud training is covered, the retention
period and the withdrawal contact. Keep consent forms and the speaker key in access-controlled
storage outside the recording folder. Obtain consent before a session. Use only scripted
recordings. Never capture real patient conversations, names, phone numbers or care details.

Use normal counter noise when the area is clear of customers who could be recorded. Recruit
several Ugandan English speakers and vary speaking rate, microphone distance, ordering and
noise across sessions. Ask dispensers to read researcher-written scripts with products from an
approved evaluation stock list, mixing brand and generic names, quantities, units and spoken
regimens. Use independent scripted examples approved by the pharmacist. Include multi-item
orders and both members of sound-alike pairs. Include several clips of exactly 10 seconds
(including natural pauses or padding) for the CPU check.

## Files

Store the dataset outside the repo. Use coded filenames such as `u03_s02_004.wav`. Record or
export one clip per utterance as mono, signed 16-bit PCM WAV at 16 kHz, at most 30 seconds. For
example, convert an existing scripted clip using
`ffmpeg -i input.wav -ac 1 -ar 16000 -c:a pcm_s16le u03_s02_004.wav`.

Use UTF-8 `truth.csv`, one row per clip. Quote text containing commas, and use semicolons to
separate expected products in their spoken order. Enter the words actually spoken and the
corresponding catalogue brand or generic or product ID. Regimen words are part of the transcript.
These example lines are evaluation input.

```csv
file,expected_text,expected_product_names
u03_s02_004.wav,"Panadol six tablets, and cetirizine one strip",Panadol;cetirizine
```

Use `catalogue.json` in the same folder to model the stock and likely alternatives. Include
eligible stock and confusable products, including products that do not appear in the evaluation
scripts. Record current stock and two separate figures for the preceding 90 days.
Use `salesCount90d` for distinct non-voided sales containing the product. The till
rounds this down to a power of two for search ranking. Use `unitsSold90d` for
base units in completed sales to rank speech hints. Missing values default to
zero. Include the same synonyms and barcodes as the till where available.
The evaluator needs product names, availability and the sale-unit structure. Use synthetic prices
and exclude customer, staff and pharmacy details.

```json
[
  {
    "id": "panadol-demo",
    "brandName": "Panadol",
    "genericName": "paracetamol",
    "strengthValue": "500",
    "strengthUnit": "mg",
    "dosageForm": "tablet",
    "kind": "medicine",
    "regClass": "OTC",
    "active": true,
    "ndaRegistered": true,
    "totalSellableBase": 50,
    "unitsSold90d": 25,
    "salesCount90d": 4,
    "units": [{"level":"tablet","name":"Tablet","baseQty":1,"sellPriceUgx":1,"splittable":true}]
  }
]
```

Assign whole speakers to training, validation and test groups before training. Keep the test
speakers and recordings held out from model selection and prompt tuning. Preserve a fixed test
manifest to compare the next model with the benchmark in [WHISPER.md](WHISPER.md).

## Score the complete line

For `--lines`, place `lines.json` alongside `truth.csv`. Key it by WAV filename, using
one entry per named item in spoken order. Have a second reviewer independently check
the IDs, counts, unit levels and the catalogue's strengths and forms before evaluation.
For the sample above, include the corresponding second product in the catalogue.

```json
{
  "u03_s02_004.wav": [
    {"productId": "panadol-demo", "qty": 6, "unitLevel": "tablet"},
    {"productId": "cetirizine-demo", "qty": 1, "unitLevel": "strip"}
  ]
}
```

`lineScores` gives positional counts for the first eligible candidate. Strength and
form refer to the catalogue entry. A conflicting spoken strength fails that comparison.
An unspoken default count does not earn credit. `joint` requires all five fields and
`readyJoint` additionally requires automatic selection without an outstanding check.
A forced choice can be appropriate. Neither score proves that instructions are correct.
The denominator is the sum of the longer line count for each clip. Omissions and
additions compare product ID multiplicities independent of order. `noHits` counts
unmatched parsed rows. Without `--lines` the report has `lineScores: null`.

`--repeat 3` runs three passes through the same clips with each loaded model.
The PCM-to-match p95 includes the evaluator IPC and local matching. Time the
actual microphone release, confirmation display and cold start on the target till
separately. Reports contain aggregates only.

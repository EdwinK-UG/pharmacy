# Fine-tuning plan for Ugandan English Voice sale

Start from the OpenAI Whisper size chosen by the CPU and accuracy benchmark. Keep a fixed
baseline for the original model with and without hints. Sunbird SALT large v3 is an evaluation
candidate pending Edwin's confirmation of the download terms.

1. Start with roughly 5–10 hours of consented scripted audio across at least 12 speakers. Review
   transcripts and product labels, remove inadvertent real conversations, and keep a record of
   consent and withdrawals. Follow the [recording guide](RECORDING-GUIDE.md).
2. Split by speaker, with separate training, validation and test speakers. Keep quiet and
   counter-noise examples in each partition. Select the run on validation data, then compare
   the original and adapted weights on the untouched test set.
3. Train low-rank adapters with PEFT/LoRA on the Whisper Transformers checkpoint. Rent a cloud
   GPU for a short pilot of a few hours if participants consented to that processing and the
   chosen provider's settings meet the recording plan. Keep copies private and remove cloud
   work files after the run. Save the dataset revision, model revision, adapter configuration,
   training seed and evaluation configuration.
4. Merge the adapter with its base checkpoint, export the Transformers model and quantise it
   with the commands in [WHISPER.md](WHISPER.md). Compare both checkpoints with and without
   stock hints. Measure held-out word error rate, matched product accuracy, forced choices
   and the four-core Windows CPU budget. Check that unfamiliar scripted stock and background
   noise do not lead to unreasonable product hypotheses.
5. Preserve the upstream MIT copyright and licence notices when distributing merged OpenAI
   weights. Record the licences of any training code or third-party inputs that apply to the
   output. Confirm the consent and dataset permissions before distributing the adapter or
   merged weights, and document the output's licence and notices with the actual release.

This plan calls for no training during the Whisper integration. Keep audio, checkpoints and
adapter weights outside the repository.

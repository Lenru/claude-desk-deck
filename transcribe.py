# python transcribe.py <wav>: prints what was said in it, nothing else (voice.mjs reads stdout).
# faster-whisper base.en on the CPU, int8: a 30 s note takes a few seconds and needs no GPU.
import sys

from faster_whisper import WhisperModel


def main():
    if len(sys.argv) != 2:
        print("usage: python transcribe.py <wav>", file=sys.stderr)
        return 2
    sys.stdout.reconfigure(encoding="utf-8")  # a piped stdout on Windows is cp1252 and dies on one accent
    try:
        model = WhisperModel("base.en", device="cpu", compute_type="int8", local_files_only=True)
    except Exception:
        model = WhisperModel("base.en", device="cpu", compute_type="int8")  # not cached yet: download it once
    # vad_filter: silence (a deck with no mic wired) gives no text instead of a made-up "Thank you."
    # initial_prompt: names Noah says that base.en otherwise mishears (a brand name came out as another word, 2026-11-21).
    segments, _ = model.transcribe(sys.argv[1], vad_filter=True,
                                   initial_prompt="Acme, Globex, Watson's Media, Noah, the hub, the deck, Metricool.")
    print(" ".join(s.text.strip() for s in segments).strip())
    return 0


if __name__ == "__main__":
    sys.exit(main())

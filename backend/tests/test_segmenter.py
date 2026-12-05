from shadow.segmenter import clean_text, cues_to_tokens, segment
from shadow.api import parse_youtube_id


def toks(text, start=0.0, step=0.4, gaps=None):
    out, t = [], start
    for i, w in enumerate(text.split()):
        t += (gaps or {}).get(i, 0)
        out.append({"w": w, "s": t, "e": t + step - 0.05})
        t += step
    return out


def test_splits_on_terminal_punctuation():
    segs = segment(toks("Hello there my friend. How are you doing today? I am fine."))
    assert [s["text"] for s in segs] == [
        "Hello there my friend.", "How are you doing today?", "I am fine."]
    assert segs[0]["start"] == 0 and segs[1]["start"] > segs[0]["end"]


def test_abbreviations_do_not_split():
    segs = segment(toks("I met Mr. Smith and Dr. Jones yesterday. It was nice to see them."))
    assert len(segs) == 2


def test_pause_before_lowercase_does_not_split():
    t = toks("So you know you get started slowly but it works. Then we go.", gaps={4: 1.7})
    assert segment(t)[0]["text"] == "So you know you get started slowly but it works."


def test_long_sentence_is_broken_at_comma():
    text = " ".join(["word"] * 15) + ", " + " ".join(["more"] * 20) + "."
    segs = segment(toks(text))
    assert len(segs) == 2 and segs[0]["text"].endswith(",")


def test_unpunctuated_uses_pauses():
    t = toks("this is the first part and here is the second part", gaps={6: 1.0})
    segs = segment(t)
    assert [s["text"] for s in segs] == ["This is the first part and", "Here is the second part"]


def test_cues_spread_timing_and_clean_noise():
    tokens = cues_to_tokens([(1.0, 3.0, "[Music] Hello world"), (2.5, 4.0, ">> Bye now")])
    assert [t["w"] for t in tokens] == ["Hello", "world", "Bye", "now"]
    assert tokens[0]["s"] == 1.0 and abs(tokens[1]["e"] - 3.0) < 0.01
    assert tokens[2]["s"] >= 3.0  # overlap clamped
    assert clean_text("I&#39;m (Applause) here") == "I'm here"


def test_parse_youtube_id():
    for url in ["https://www.youtube.com/watch?v=arj7oStGLkU&t=10s", "https://youtu.be/arj7oStGLkU",
                "https://youtube.com/shorts/arj7oStGLkU", "arj7oStGLkU",
                "https://m.youtube.com/watch?feature=share&v=arj7oStGLkU"]:
        assert parse_youtube_id(url) == "arj7oStGLkU"
    assert parse_youtube_id("https://example.com") is None

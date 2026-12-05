from shadow.compare import compare, num_to_words


def statuses(r):
    return [w["status"] for w in r["words"]]


def test_perfect_match_ignores_case_and_punctuation():
    r = compare("Now, when a normal student writes a paper.", "now when a normal student writes a paper")
    assert r["score"] == 100 and set(statuses(r)) == {"ok"} and r["extra"] == []


def test_missed_words():
    r = compare("I had to write a lot of papers.", "I had to write papers")
    assert statuses(r) == ["ok", "ok", "ok", "ok", "missed", "missed", "missed", "ok"]
    assert r["score"] == round(100 * 5 / 8)


def test_typo_is_close():
    r = compare("It was a very bad thesis.", "It was a very bad thesys")
    assert statuses(r)[-1] == "close"
    assert 90 < r["score"] < 100


def test_extra_words_reported_and_penalised():
    r = compare("That would be the plan.", "That would be uh the plan")
    assert r["extra"] == ["uh"] and set(statuses(r)) == {"ok"} and r["score"] < 100


def test_numbers_match_words():
    assert num_to_words(90) == "ninety" and num_to_words(1205) == "one thousand two hundred five"
    r = compare("my 90-page senior thesis", "my ninety page senior thesis")
    assert r["score"] == 100


def test_contractions_and_curly_quotes():
    assert compare("I don’t know.", "i dont know")["score"] == 100


def test_empty_attempt():
    r = compare("Hello there.", "")
    assert r["score"] == 0 and set(statuses(r)) == {"missed"}

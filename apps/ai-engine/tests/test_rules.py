from dataclasses import replace
from datetime import timedelta

import pytest
from conftest import START

from app.evidence import Evidence
from app.llm import ModelAnswer, ModelHypothesis
from app.rules import is_conclusive, judge


def item(source: str, changed: bool | None) -> Evidence:
    return Evidence(source, "shop", "", None, {}, 1, [], changed, START, f"{source}{changed}")


EVIDENCE = {
    "E1": item("logs", True),
    "E2": item("metrics", True),
    "E3": item("deployments", True),
    "E4": item("logs", False),
    "E5": item("metrics", False),
    "E6": item("logs", None),
    "E7": item("metrics", None),
    "E8": item("logs", True),
}


def answer_of(*hypotheses: tuple[str, list[str], list[str]]) -> ModelAnswer:
    return ModelAnswer(
        summary="s",
        hypotheses=[
            ModelHypothesis(
                statement="x", strength=strength, supports=supports, contradicts=against
            )
            for strength, supports, against in hypotheses
        ],
        next_steps=[],
    )


@pytest.mark.parametrize(
    ("supports", "limit"),
    [
        (["E1"], "moderate"),
        (["E1", "E8"], "moderate"),
        (["E2"], "moderate"),
        (["E3"], "weak"),
        (["E1", "E2"], "strong"),
        (["E1", "E3"], "strong"),
        (["E3", "E5"], "weak"),  # what did not change is no second source
        (["E1", "E5"], "moderate"),
        (["E4"], None),
        (["E4", "E5"], None),
        (["E6"], "moderate"),
        (["E6", "E7"], "moderate"),  # nothing to compare with
        (["E1", "E7"], "strong"),
    ],
)
def test_how_strong_a_hypothesis_may_be(supports, limit):
    judged = judge(answer_of(("strong", supports, [])), EVIDENCE)
    assert [hypothesis.strength for hypothesis in judged.hypotheses] == ([limit] if limit else [])
    assert judged.without_change == (limit is None)


def at(source: str, minute: float, *, is_start: bool = True, changed: bool = True) -> Evidence:
    time = START + timedelta(minutes=minute)
    return replace(item(source, changed), first_at=time, is_start=is_start)


@pytest.mark.parametrize(
    ("others", "is_too_late"),
    [
        ([at("logs", 12), at("metrics", 13)], False),
        ([at("logs", 12), at("metrics", 0)], True),
        ([at("logs", 7), at("metrics", 12)], False),  # a deployment takes some minutes
        ([at("logs", 6.9), at("metrics", 12)], True),
        ([at("logs", 0, is_start=False), at("metrics", 12)], False),  # it was there before too
        ([at("logs", 0, changed=False), at("metrics", 12)], False),
        ([at("deployments", 0), at("metrics", 12)], False),
        ([at("deployments", 0), at("metrics", 2)], False),  # started at 0, ended at 12
    ],
)
def test_a_deployment_cannot_cause_what_began_before_it(others, is_too_late):
    evidence = {"E1": at("deployments", 12), "E2": others[0], "E3": others[1]}
    judged = judge(answer_of(("strong", ["E1", "E2", "E3"], [])), evidence)
    [kept] = judged.hypotheses
    assert (kept.strength, judged.with_late_deployment) == (
        ("weak", 1) if is_too_late else ("strong", 0)
    )
    # Only if the deployment speaks for the explanation.
    judged = judge(answer_of(("strong", ["E2", "E3"], ["E1"])), evidence)
    assert judged.with_late_deployment == 0


@pytest.mark.parametrize("strength", ["weak", "moderate", "strong"])
def test_never_makes_a_hypothesis_stronger(strength):
    [kept] = judge(answer_of((strength, ["E1", "E2"], [])), EVIDENCE).hypotheses
    assert kept.strength == strength


@pytest.mark.parametrize(
    ("supports", "against"),
    [
        (["E1", "E99"], []),
        (["E1"], ["E99"]),
        (["E1", "E1"], []),
        (["E1"], ["E1"]),
        (["E1"], ["E2", "E2"]),
        (["e1"], []),
    ],
)
def test_leaves_out_a_hypothesis_with_wrong_citations(supports, against):
    judged = judge(answer_of(("strong", supports, against), ("weak", ["E1"], ["E4"])), EVIDENCE)
    assert [hypothesis.strength for hypothesis in judged.hypotheses] == ["weak"]
    assert (judged.with_wrong_citations, judged.without_change) == (1, 0)


def test_is_conclusive_only_with_more_than_weak_hypotheses():
    def kept(*strengths: str) -> list[ModelHypothesis]:
        return answer_of(*[(strength, ["E1"], []) for strength in strengths]).hypotheses

    assert not is_conclusive([])
    assert not is_conclusive(kept("weak", "weak"))
    assert is_conclusive(kept("weak", "moderate"))
    assert is_conclusive(kept("strong"))

import json

import pytest
from conftest import BEFORE, DURING, Place, Telemetry, add_place

from app import evidence as evidence_module
from app.llm import ToolCall
from app.tools import Neighbour, Toolbox, open_toolbox

pytestmark = pytest.mark.anyio

ALL_TOOLS = ["search_logs", "list_metrics", "get_metric_timeseries", "get_deployment_history"]


def environment_of(telemetry: Telemetry, place: Place) -> str:
    [name] = telemetry.admin.execute(
        "select name from service_environments where id = %s", [place.environment_id]
    ).fetchone()
    return name


def add_neighbour(telemetry: Telemetry, *, same_environment: bool = True) -> Place:
    """Another service of the organization, not connected yet."""
    place = add_place(telemetry.admin, telemetry.place.organization_id)
    if same_environment:
        telemetry.admin.execute(
            "update service_environments set name = %s where id = %s",
            [environment_of(telemetry, telemetry.place), place.environment_id],
        )
    return place


def connect(telemetry: Telemetry, caller: Place, called: Place) -> None:
    telemetry.admin.execute(
        "insert into service_dependencies (organization_id, service_id, depends_on_id) "
        "values (%s, %s, %s)",
        [caller.organization_id, caller.service_id, called.service_id],
    )


async def open_for(worker, telemetry: Telemetry) -> Toolbox:
    return await open_toolbox(worker, telemetry.scope)


async def test_reaches_the_services_on_both_sides_and_no_further(worker, telemetry):
    called, caller, far, unconnected = (add_neighbour(telemetry) for _ in range(4))
    connect(telemetry, telemetry.place, called)
    connect(telemetry, caller, telemetry.place)
    connect(telemetry, called, far)
    names = {place: telemetry.service_name(place) for place in (called, caller, far, unconnected)}
    for place, name in names.items():
        telemetry.log(f"from {name}", place=place)
    own = telemetry.scope.service
    toolbox = await open_for(worker, telemetry)
    assert toolbox.services == [own, names[called], names[caller]]
    assert toolbox.neighbours == [
        Neighbour(names[called], is_called=True, is_caller=False),
        Neighbour(names[caller], is_called=False, is_caller=True),
    ]
    assert toolbox.gaps == []
    for place in (called, caller):
        result = await toolbox.run(ToolCall("search_logs", {"service": names[place]}))
        [item] = result.found.items
        assert (item.excerpt, item.service) == (f"from {names[place]}", names[place])
    for place in (far, unconnected):
        for tool in ALL_TOOLS:
            arguments = {"service": names[place]}
            if tool == "get_metric_timeseries":
                arguments["name"] = "x"
            result = await toolbox.run(ToolCall(tool, arguments))
            assert (result.problem, result.found.items) == ("out_of_scope", [])


async def test_two_services_that_call_each_other_are_one_neighbour(worker, telemetry):
    other = add_neighbour(telemetry)
    connect(telemetry, telemetry.place, other)
    connect(telemetry, other, telemetry.place)
    connect(telemetry, telemetry.place, telemetry.place)
    toolbox = await open_for(worker, telemetry)
    name = telemetry.service_name(other)
    assert toolbox.neighbours == [Neighbour(name, is_called=True, is_caller=True)]


async def test_a_neighbour_without_that_environment_is_a_gap(worker, telemetry):
    other = add_neighbour(telemetry, same_environment=False)
    connect(telemetry, telemetry.place, other)
    name = telemetry.service_name(other)
    toolbox = await open_for(worker, telemetry)
    assert toolbox.services == [telemetry.scope.service]
    assert [neighbour.name for neighbour in toolbox.neighbours] == [name]
    assert toolbox.gaps == [
        f"{name} could not be checked, because it has no environment of this name"
    ]


async def test_checks_at_most_twenty_neighbours(worker, telemetry):
    for _ in range(21):
        connect(telemetry, telemetry.place, add_neighbour(telemetry))
    toolbox = await open_for(worker, telemetry)
    assert len(toolbox.services) == 21
    assert toolbox.gaps == ["Only 20 of 21 connected services could be checked"]


@pytest.mark.parametrize(
    ("name", "arguments", "problem"),
    [
        ("drop_tables", {}, "unknown_tool"),
        ("get_service_dependencies", {}, "unknown_tool"),
        ("search_logs", {"organization_id": "x"}, "invalid_arguments"),
        ("search_logs", {"environment": "production"}, "invalid_arguments"),
        ("search_logs", {"from": "2020-01-01T00:00:00Z"}, "invalid_arguments"),
        ("search_logs", {"contains": 5}, "invalid_arguments"),
        ("search_logs", {"contains": "a\0b"}, "invalid_arguments"),
        ("search_logs", {"contains": "\ud800"}, "invalid_arguments"),
        ("search_logs", {"contains": "  "}, "invalid_arguments"),
        ("search_logs", {"contains": "503 12"}, "invalid_arguments"),  # any number, so anything
        ("list_metrics", {"name": "x"}, "invalid_arguments"),
        ("get_metric_timeseries", {}, "invalid_arguments"),
        ("get_metric_timeseries", {"name": "x' or 1=1"}, "invalid_arguments"),
        ("list_metrics", {"service": "b-service"}, "out_of_scope"),
        ("list_metrics", {"service": ["x"]}, "out_of_scope"),
        ("list_metrics", {"service": None}, "invalid_arguments"),
    ],
)
async def test_refuses_what_is_not_allowed(worker, telemetry, name, arguments, problem):
    telemetry.log("a b")
    telemetry.metric("x", 1)
    toolbox = await open_for(worker, telemetry)
    call = ToolCall(name, {"service": telemetry.scope.service, **arguments})
    result = await toolbox.run(call)
    assert (result.problem, result.found.items) == (problem, [])


async def test_the_model_learns_only_names_it_may_use(worker, telemetry):
    toolbox = await open_for(worker, telemetry)
    schemas = toolbox.schemas()
    assert [schema["function"]["name"] for schema in schemas] == ALL_TOOLS
    text = json.dumps(schemas)
    for value in telemetry.place:
        assert str(value) not in text
    for schema in schemas:
        service = schema["function"]["parameters"]["properties"]["service"]
        assert service["enum"] == [telemetry.scope.service]


async def test_empty_optional_arguments_are_left_out(worker, telemetry):
    telemetry.log("pool empty")
    toolbox = await open_for(worker, telemetry)
    for contains in (None, ""):
        call = ToolCall("search_logs", {"service": telemetry.scope.service, "contains": contains})
        assert len((await toolbox.run(call)).found.items) == 1


async def test_a_slow_query_is_a_problem_but_no_error(worker, telemetry, monkeypatch):
    telemetry.log("pool empty")
    toolbox = await open_for(worker, telemetry)
    call = ToolCall("search_logs", {"service": telemetry.scope.service})
    with monkeypatch.context() as patch:
        patch.setattr(evidence_module, "_LOGS", "select pg_sleep(5), %(severities)s::text[]")
        await worker.execute("set statement_timeout = 100")
        result = await toolbox.run(call)
    assert (result.problem, result.found.items) == ("too_slow", [])
    # The connection still works.
    assert len((await toolbox.run(call)).found.items) == 1


async def test_says_whether_the_service_was_there_before(worker, telemetry):
    call = ToolCall("search_logs", {"service": telemetry.scope.service})
    telemetry.log("x", DURING)
    toolbox = await open_for(worker, telemetry)
    await toolbox.run(call)
    assert not toolbox.has_sent_before()
    telemetry.log("x", BEFORE, severity="INFO")
    toolbox = await open_for(worker, telemetry)
    await toolbox.run(call)
    assert toolbox.has_sent_before()

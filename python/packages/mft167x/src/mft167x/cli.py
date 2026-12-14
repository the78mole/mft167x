"""Command line interface for the 167x tester family."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import click

from mft167x.ble import Mft167xBleClient
from mft167x.project import build_project, encode_project, project_code_of
from mft167x.protocol import Mft167xClient, ProjectExistsError, ProtocolError, decode_avro_container
from mft167x.transport import TransportError, find_serial_port


@click.group()
@click.option(
    "--port",
    default=None,
    help="Serial port of the USB connection (e.g. COM3 or /dev/ttyACM0). Default: auto-detect by USB VID/PID.",
)
@click.option(
    "--ble",
    is_flag=True,
    help="Connect over Bluetooth Low Energy instead of USB (read-only: everything except write-project / delete-project).",
)
@click.option(
    "--address",
    default=None,
    help="Bluetooth address of the tester (implies --ble). Default: the one tester in range.",
)
@click.option("--timeout", default=10.0, show_default=True, help="Timeout for text commands in seconds.")
@click.version_option(package_name="mft167x")
@click.pass_context
def cli(ctx: click.Context, port: str | None, ble: bool, address: str | None, timeout: float) -> None:
    """Talk to a Fluke 1672 / 1673 FC / 1674 FC installation tester over USB or Bluetooth."""
    ctx.ensure_object(dict)
    use_ble = ble or address is not None
    if use_ble and port:
        raise click.UsageError("--port is for USB and cannot be combined with --ble / --address.")
    ctx.obj["port"] = port
    ctx.obj["ble"] = use_ble
    ctx.obj["address"] = address
    ctx.obj["timeout"] = timeout


def _connection_label(ctx: click.Context) -> str:
    if ctx.obj["ble"]:
        return f"Bluetooth {ctx.obj['address']}" if ctx.obj["address"] else "Bluetooth"
    return ctx.obj["port"]


def _open_client(ctx: click.Context) -> Any:
    """Open a USB or Bluetooth client, depending on the global options."""
    if ctx.obj["ble"]:
        return Mft167xBleClient(ctx.obj["address"], timeout=ctx.obj["timeout"])
    port = _resolve_port(ctx)
    ctx.obj["port"] = port
    return Mft167xClient(port, timeout=ctx.obj["timeout"])


def _resolve_port(ctx: click.Context) -> str:
    port = ctx.obj["port"]
    if port:
        return port
    try:
        return find_serial_port()
    except TransportError as exc:
        raise click.ClickException(str(exc)) from exc


@cli.command()
@click.pass_context
def identify(ctx: click.Context) -> None:
    """Show model, firmware and serial number (ID command)."""
    try:
        with _open_client(ctx) as client:
            info = client.identify()
    except (ProtocolError, TransportError) as exc:
        raise click.ClickException(str(exc)) from exc

    click.echo(f"Connection:        {_connection_label(ctx)}")
    click.echo(f"Device:            {info.name}")
    click.echo(f"Firmware version:  {info.version}")
    click.echo(f"Protocol version:  {info.protocol_version}")
    click.echo(f"Serial number:     {info.serial_number or '(not in ID response)'}")
    if info.extra_fields:
        click.echo(f"Other raw fields:  {', '.join(info.extra_fields)}  (meaning unknown)")


@cli.command("get-time")
@click.pass_context
def get_time(ctx: click.Context) -> None:
    """Read the tester clock (XG command over USB)."""
    try:
        with _open_client(ctx) as client:
            device_time = client.read_time()
    except (ProtocolError, TransportError) as exc:
        raise click.ClickException(str(exc)) from exc
    click.echo(f"Tester time: {device_time.isoformat(sep=' ')}")


@cli.command("set-time")
@click.option("--yes", is_flag=True, help="Skip the confirmation and set the tester clock to the PC time right away.")
@click.pass_context
def set_time(ctx: click.Context, yes: bool) -> None:
    """Set the tester clock to the current PC time (XS command over USB)."""
    if not yes:
        click.confirm("Set the tester clock to the current PC time now?", abort=True)
    try:
        with _open_client(ctx) as client:
            client.write_time()
    except (ProtocolError, TransportError) as exc:
        raise click.ClickException(str(exc)) from exc
    click.echo("Tester clock set.")


def _result_line(result: dict[str, Any]) -> str:
    value = result.get("value", "")
    unit = f"{result.get('unitPrefix', '')}{result.get('unit', '')}"
    limit = result.get("limit", "")
    status = result.get("resultStatus") or result.get("status") or ""
    line = f"{result.get('name', '')}: {value}{unit}".rstrip()
    extras = []
    if limit:
        extras.append(f"Limit: {limit}")
    if status:
        extras.append(f"Status: {status}")
    if extras:
        line += f"  ({', '.join(extras)})"
    return line


def _format_parameters(result: dict[str, Any]) -> str:
    """Format ``result['parameters']`` (e.g. RCD type/current/polarity/multiplier).

    These parameters define WHICH sub-test was run (e.g. RCD type AC vs. B,
    half-wave 0°/180°, multiple x1/x5). Without them a result cannot be
    interpreted unambiguously.
    """
    params = result.get("parameters", [])
    if not params:
        return ""
    return ", ".join(f"{p.get('name', '')}={p.get('value', '')}" for p in params)


def _print_tests(tests: list[dict[str, Any]], indent: str) -> None:
    for test in tests:
        results = test.get("results", [])
        if not results:
            continue
        click.echo(f"{indent}{test.get('function', '')}")
        for result in results:
            click.echo(f"{indent}  {_result_line(result)}")
            params_text = _format_parameters(result)
            if params_text:
                click.echo(f"{indent}    [{params_text}]")
            for sub in result.get("subResults", []):
                click.echo(f"{indent}    - {_result_line(sub)}")


def _print_project_tree(project: dict[str, Any]) -> None:
    desc = project.get("projectDescription", {})
    client = project.get("client", {})
    site = project.get("site", {})
    click.echo(f"Project {project.get('projectCode', '')}: {project.get('projectName', '')}")
    click.echo(f"  Status:       {desc.get('status', '')}")
    click.echo(f"  Certificate:  {desc.get('certificateType', '')}")
    click.echo(f"  Order no.:    {desc.get('orderNo', '')}")
    click.echo(f"  Client:       {client.get('name', '')}")
    click.echo(f"  Site:         {site.get('name', '')}")

    for board in project.get("distributionBoards", []):
        click.echo(f"\n  Distribution board {board.get('code', '')}: {board.get('name', '')}")
        board_desc = board.get("distributionBoardDescription", {})
        click.echo(f"    System: {board_desc.get('systemType', '')}, phases: {board_desc.get('nrOfPhases', '')}")
        _print_tests(board.get("distributionBoardTests", []), indent="    ")

        for circuit in board.get("circuits", []):
            circuit_desc = circuit.get("circuitDescription", {})
            click.echo(f"\n    Circuit {circuit.get('code', '')}: {circuit.get('name', '')}")
            if circuit_desc.get("description"):
                click.echo(f"      Description: {circuit_desc['description']}")
            _print_tests(circuit.get("circuitTests", []), indent="      ")

            for test_point in circuit.get("testPoints", []):
                click.echo(f"      Test point {test_point.get('code', '')}: {test_point.get('name', '')}")
                _print_tests(test_point.get("testPointTests", []), indent="        ")


@cli.command("read-project")
@click.argument("project_code")
@click.option("--json", "as_json", is_flag=True, help="Print the complete project as JSON instead of a tree.")
@click.pass_context
def read_project(ctx: click.Context, project_code: str, as_json: bool) -> None:
    """Read one project including circuits and measurements (QRP command)."""
    try:
        with _open_client(ctx) as client:
            result = client.read_project(project_code)
    except (ProtocolError, TransportError) as exc:
        raise click.ClickException(str(exc)) from exc

    if as_json:
        click.echo(json.dumps(result, indent=2, ensure_ascii=False))
        return

    projects = result.get("data", {}).get("projects", [])
    if not projects:
        click.echo(f"Project {project_code!r} not found or empty.")
        return
    for project in projects:
        _print_project_tree(project)


@cli.command("list-projects")
@click.option("--json", "as_json", is_flag=True, help="Print JSON instead of a table.")
@click.pass_context
def list_projects(ctx: click.Context, as_json: bool) -> None:
    """List the projects stored on the tester (RLP command)."""
    try:
        with _open_client(ctx) as client:
            result = client.read_project_list()
    except (ProtocolError, TransportError) as exc:
        raise click.ClickException(str(exc)) from exc

    if as_json:
        click.echo(json.dumps(result, indent=2, ensure_ascii=False))
        return

    projects = result.get("data", {}).get("projectList", [])
    if not projects:
        click.echo("No projects found on the tester.")
        return

    header = ("Code", "Name", "Client", "Site")
    rows = [
        (
            p.get("projectCode", ""),
            p.get("projectName", ""),
            p.get("client", {}).get("name", ""),
            p.get("site", {}).get("name", ""),
        )
        for p in projects
    ]
    widths = [max(len(str(r[i])) for r in [header, *rows]) for i in range(4)]
    click.echo("  ".join(h.ljust(w) for h, w in zip(header, widths, strict=True)))
    click.echo("  ".join("-" * w for w in widths))
    for row in rows:
        click.echo("  ".join(str(c).ljust(w) for c, w in zip(row, widths, strict=True)))
    click.echo(f"\n{len(projects)} project(s) on the tester.")


def _require_usb(ctx: click.Context, command: str) -> None:
    if ctx.obj["ble"]:
        raise click.UsageError(f"{command} is only possible over USB; the tester's Bluetooth interface is read-only.")


def _load_project(path: Path) -> tuple[str, bytes]:
    """Load a project file and return its code and the encoded Avro container.

    Accepts a compact layout (JSON, see :func:`mft167x.project.build_project`), a full
    project record as printed by ``read-project --json``, or a raw ``.avro`` container.
    """
    if path.suffix.lower() == ".avro":
        payload = path.read_bytes()
        return project_code_of(decode_avro_container(payload)), payload
    data = json.loads(path.read_text(encoding="utf-8"))
    record = data if "data" in data else build_project(data)
    return project_code_of(record), encode_project(record)


@cli.command("write-project")
@click.argument("project_file", type=click.Path(exists=True, dir_okay=False, path_type=Path))
@click.option("--replace", is_flag=True, help="Delete a project with the same code first (its measurements are lost).")
@click.option("--yes", is_flag=True, help="Skip the confirmation for --replace.")
@click.pass_context
def write_project(ctx: click.Context, project_file: Path, replace: bool, yes: bool) -> None:
    """Write a new project to the tester (QWP command, USB only).

    PROJECT_FILE is a JSON layout with boards, circuits and test points, a full
    project as printed by read-project --json, or an .avro file.
    """
    _require_usb(ctx, "Writing projects")
    try:
        code, payload = _load_project(project_file)
    except (ValueError, OSError) as exc:
        raise click.ClickException(f"Cannot use {project_file}: {exc}") from exc
    try:
        with _open_client(ctx) as client:
            codes = [p.get("projectCode") for p in client.read_project_list()["data"]["projectList"]]
            if code in codes:
                if not replace:
                    raise ProjectExistsError(
                        f"Project {code!r} already exists on the tester. Use --replace to delete and rewrite it."
                    )
                if not yes:
                    click.confirm(
                        f"Delete project {code!r} on the tester, including all its measurements, and write it again?",
                        abort=True,
                    )
                client.delete_project(code)
            client.write_project(payload)
    except (ProtocolError, TransportError) as exc:
        raise click.ClickException(str(exc)) from exc
    click.echo(f"Project {code!r} written ({len(payload)} bytes).")


@cli.command("delete-project")
@click.argument("project_code")
@click.option("--yes", is_flag=True, help="Skip the confirmation.")
@click.pass_context
def delete_project(ctx: click.Context, project_code: str, yes: bool) -> None:
    """Delete a project and all its measurements from the tester (QDP command, USB only)."""
    _require_usb(ctx, "Deleting projects")
    if not yes:
        click.confirm(f"Delete project {project_code!r} and all its measurements from the tester?", abort=True)
    try:
        with _open_client(ctx) as client:
            codes = [p.get("projectCode") for p in client.read_project_list()["data"]["projectList"]]
            if project_code not in codes:
                raise ProtocolError(f"Project {project_code!r} not found on the tester.")
            client.delete_project(project_code)
    except (ProtocolError, TransportError) as exc:
        raise click.ClickException(str(exc)) from exc
    click.echo(f"Project {project_code!r} deleted.")


def main() -> None:
    cli(obj={})


if __name__ == "__main__":
    sys.exit(main())

"""
Dumps FluidNinja parameters for study: material instances, textures, sampled curves (JSON) and
Unreal object text (T3D) for Blueprint defaults, Niagara systems and the actors of the open level.

In the Unreal 5.6 editor (Python Editor Script Plugin enabled):
  1. Open the level to study, e.g. Fire_Smoke_Explosive, or list several in LEVELS.
  2. File > Execute Python Script... > this file.
Output: <Project>/Saved/ninja_export/. Read-only: no asset or level is changed or saved.
T3D omits values equal to the defaults: read an actor together with its Blueprint's defaults.
The output is reference material from a licensed product. Do not commit it.
"""
import json
import os
import re
import zlib
import unreal

ROOT = os.environ.get("NINJA_ROOT", "/Game/FluidNinjaLive")  # where the content lives
FILTER = os.environ.get("NINJA_FILTER", "")                  # e.g. "Bonfire"; empty = everything
# Comma-separated level paths to open and export in turn; empty = only the level that is open now.
# Save your work first: opening a level drops unsaved changes in the current one.
LEVELS = [p.strip() for p in os.environ.get("NINJA_LEVELS", "").split(",") if p.strip()]
OUT = os.path.abspath(os.path.join(unreal.Paths.project_saved_dir(), "ninja_export"))
CURVE_SAMPLES = 65
TEXT_CLASSES = ("Blueprint", "NiagaraSystem", "NiagaraEmitter", "NiagaraScript", "NiagaraParameterCollection",
                "NiagaraDataChannelAsset", "MaterialParameterCollection", "NinjaPreset_C")

mel = unreal.MaterialEditingLibrary
eal = unreal.EditorAssetLibrary
result = {"root": ROOT, "engine": unreal.SystemLibrary.get_engine_version(), "levels": {},
          "material_instances": {}, "textures": {}, "curves": {}, "text": {},
          "class_counts": {}, "errors": []}


def attempt(where, fn):
    """One bad value must not stop the dump, but it must be reported."""
    try:
        return fn()
    except Exception as e:  # noqa: BLE001
        result["errors"].append(f"{where}: {e}")
        return None


def path_of(obj):
    return obj.get_path_name() if obj else None


def color(c):
    return [round(v, 6) for v in (c.r, c.g, c.b, c.a)]


def dump_material_instance(path, mi):
    out = {"parent_chain": []}
    parent = mi.get_editor_property("parent")
    while parent:
        out["parent_chain"].append(path_of(parent))
        parent = parent.get_editor_property("parent") if isinstance(parent, unreal.MaterialInstance) else None
    kinds = (
        ("scalars", mel.get_scalar_parameter_names, mel.get_material_instance_scalar_parameter_value, lambda v: round(v, 6)),
        ("vectors", mel.get_vector_parameter_names, mel.get_material_instance_vector_parameter_value, color),
        ("textures", mel.get_texture_parameter_names, mel.get_material_instance_texture_parameter_value, path_of),
        ("static_switches", mel.get_static_switch_parameter_names, mel.get_material_instance_static_switch_parameter_value, bool),
    )
    for key, names, value, convert in kinds:
        out[key] = {str(n): attempt(f"{path} {key}.{n}", lambda: convert(value(mi, n))) for n in names(mi)}
    return out


def dump_texture(path, tex):
    out = {"class": tex.get_class().get_name()}
    if isinstance(tex, unreal.TextureRenderTarget2D):
        out["size"] = [tex.get_editor_property("size_x"), tex.get_editor_property("size_y")]
        out["format"] = str(tex.get_editor_property("render_target_format"))
    else:
        out["size"] = [tex.blueprint_get_size_x(), tex.blueprint_get_size_y()]
        out["compression"] = str(tex.get_editor_property("compression_settings"))
        out["srgb"] = tex.get_editor_property("srgb")
    return out


def dump_curve(path, curve):
    # The keys are not readable from Python, so sample the evaluated curve.
    if isinstance(curve, unreal.CurveFloat):
        read = lambda t: round(curve.get_float_value(t), 6)
    elif isinstance(curve, unreal.CurveLinearColor):
        read = lambda t: color(curve.get_linear_color_value(t))
    else:
        read = lambda t: [round(v, 6) for v in curve.get_vector_value(t).to_tuple()]
    start, end = curve.get_time_range()
    count = CURVE_SAMPLES if end > start else 1
    times = [start + (end - start) * i / max(count - 1, 1) for i in range(count)]
    return {"class": curve.get_class().get_name(), "time_range": [start, end], "samples": [read(t) for t in times]}


def export_text(obj, folder, name):
    # Short, unique file names: Windows limits the whole path to 260 characters.
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", name)[-60:].strip("_")
    relative = f"{folder}/{stem}_{zlib.crc32(obj.get_path_name().encode()):08x}.t3d"
    target = os.path.join(OUT, relative)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    task = unreal.AssetExportTask()
    task.object = obj
    task.exporter = unreal.ObjectExporterT3D()
    task.filename = target
    task.automated = True
    task.prompt = False
    task.replace_identical = True
    if not unreal.Exporter.run_asset_export_task(task) or not os.path.isfile(target):
        raise RuntimeError("T3D export failed")
    return relative


def dump_asset(path, cls):
    asset = eal.load_asset(path)
    if asset is None:
        raise RuntimeError("could not load")
    if cls == "MaterialInstanceConstant":
        result["material_instances"][path] = dump_material_instance(path, asset)
    elif cls in ("Texture2D", "TextureRenderTarget2D"):
        result["textures"][path] = dump_texture(path, asset)
    elif cls in ("CurveFloat", "CurveLinearColor", "CurveVector"):
        result["curves"][path] = dump_curve(path, asset)
    elif cls == "Blueprint":
        generated = asset.generated_class()
        if generated is None:
            raise RuntimeError("Blueprint has no generated class")
        result["text"][path] = export_text(unreal.get_default_object(generated), "blueprint_defaults", path.split(".")[0])
    else:
        result["text"][path] = export_text(asset, "assets", path.split(".")[0])


def dump_level():
    world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()
    level = world.get_name()
    actors = {}
    result["levels"][level] = {"path": path_of(world), "actors": actors}
    for actor in unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors():
        name = actor.get_path_name().split(":")[-1]
        label = actor.get_actor_label()
        text = None
        if not isinstance(actor, unreal.LandscapeProxy):  # megabytes of height data per tile
            text = attempt(f"actor {label}", lambda: export_text(actor, f"actors/{level}", label))
        t = actor.get_actor_transform()
        actors[name] = {"label": label, "class": path_of(actor.get_class()), "text": text,
                        "location_cm": list(t.translation.to_tuple()), "scale": list(t.scale3d.to_tuple())}


def main():
    wanted = ("MaterialInstanceConstant", "Texture2D", "TextureRenderTarget2D",
              "CurveFloat", "CurveLinearColor", "CurveVector") + TEXT_CLASSES
    assets = [a for a in eal.list_assets(ROOT, recursive=True, include_folder=False) if FILTER.lower() in a.lower()]
    if not assets:
        unreal.log_error(f"[ninja-export] nothing under {ROOT}; set ROOT to the folder shown in the Content Browser")
    os.makedirs(OUT, exist_ok=True)
    try:
        if not LEVELS:
            attempt("open level", dump_level)
        for path in LEVELS:
            if unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).load_level(path):
                attempt(path, dump_level)
            else:
                result["errors"].append(f"{path}: could not open level")
        with unreal.ScopedSlowTask(len(assets), "Exporting FluidNinja parameters") as task:
            task.make_dialog(True)
            for path in assets:
                if task.should_cancel():
                    result["errors"].append("cancelled: the export is incomplete")
                    break
                task.enter_progress_frame(1)
                cls = str(eal.find_asset_data(path).asset_class_path.asset_name)
                result["class_counts"][cls] = result["class_counts"].get(cls, 0) + 1
                if cls in wanted:
                    attempt(path, lambda: dump_asset(path, cls))
    finally:
        with open(os.path.join(OUT, "ninja_export.json"), "w", encoding="utf-8") as f:
            json.dump(result, f, indent=1, ensure_ascii=False)
    counts = ", ".join(f"{len(result[k])} {k}" for k in ("material_instances", "textures", "curves", "text", "levels", "errors"))
    unreal.log(f"[ninja-export] wrote {OUT}: {counts}")


main()

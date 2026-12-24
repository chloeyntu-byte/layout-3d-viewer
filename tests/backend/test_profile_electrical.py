#!/usr/bin/env python3
"""Optional electrical profile data (conductivity, sheet/cut resistance, dielectrics, substrate).

The values flow from a schemaVersion-1 profile into layout layers and `technology`; profiles
without them must produce exactly the same output as before. All numbers here are synthetic.
"""

from __future__ import print_function

import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "tools"))

import pdk_profile  # noqa: E402
import import_stream_layout  # noqa: E402

BASE_PROFILE = {
    "schemaVersion": 1, "id": "electrical-fixture", "version": 1,
    "streamLayers": {
        "1/0": {"name": "M1", "kind": "metal", "semantic": "metal", "routing": True, "metal": 1,
                "stackIndex": 3.0, "thicknessUm": 0.5, "conductivitySPerM": 5.8e7},
        "2/0": {"name": "V1", "kind": "via", "semantic": "via", "routing": True, "stackIndex": 4.0,
                "thicknessUm": 0.3, "lowerLayer": "M1", "upperLayer": "M2",
                "resistancePerCutOhm": 1.5, "cutSizeUm": [0.2, 0.25]},
        "3/0": {"name": "M2", "kind": "metal", "semantic": "metal", "routing": True, "metal": 2,
                "stackIndex": 5.0, "thicknessUm": 0.5, "sheetResistanceOhmSq": 0.04,
                "electrical": {"rhoVsWidth": [[0.1, 0.05], [1.0, 0.04]], "note": "synthetic"}},
        "4/0": {"name": "M2_SLOT", "kind": "marker", "stackIndex": 5.0},
    },
    "electricalExtras": {"temperatureC": 25, "model": "synthetic"},
    "dielectrics": [{"name": "fixture oxide", "zBottomUm": 0.0, "zTopUm": 1.3, "epsilonR": 3.9}],
    "substrate": {"zTopUm": 0.0, "epsilonR": 11.9, "resistivityOhmCm": 10},
}


class ProfileElectricalTests(unittest.TestCase):
    def test_validation_accepts_fields_and_rejects_bad_values(self):
        pdk_profile._validate_profile(copy.deepcopy(BASE_PROFILE), "fixture")
        for mutate in (
            lambda p: p["streamLayers"]["1/0"].update(conductivitySPerM=-1),
            lambda p: p["streamLayers"]["2/0"].update(cutSizeUm=[0.2]),
            lambda p: p["streamLayers"]["2/0"].update(resistancePerCutOhm="2"),
            lambda p: p["dielectrics"][0].update(zTopUm=-1),
            lambda p: p["dielectrics"][0].update(epsilonR=0),
            lambda p: p["substrate"].update(resistivityOhmCm=0),
            lambda p: p["substrate"].update(extra=1),
            lambda p: p["streamLayers"]["3/0"].update(electrical=[1, 2]),
            lambda p: p["streamLayers"]["3/0"].update(electrical={"bad": float("nan")}),
            lambda p: p.update(electricalExtras="x"),
        ):
            profile = copy.deepcopy(BASE_PROFILE)
            mutate(profile)
            with self.assertRaises(pdk_profile.ProfileError):
                pdk_profile._validate_profile(profile, "fixture")

    def test_helpers(self):
        info = {"kind": "metal", "conductivitySPerM": 5.8e7, "cutSizeUm": None}
        self.assertEqual(pdk_profile.electrical_layer_properties(info), {"conductivitySPerM": 5.8e7})
        self.assertEqual(pdk_profile.profile_stack_metadata({"id": "x"}), {})
        stack = pdk_profile.profile_stack_metadata(BASE_PROFILE)
        self.assertEqual(stack["substrate"]["epsilonR"], 11.9)
        self.assertEqual(len(stack["dielectrics"]), 1)

    def test_stream_layers_also_apply_to_named_oa_layers(self):
        registry = pdk_profile.load_registry()
        profile = copy.deepcopy(BASE_PROFILE)
        profile["_profileHash"] = profile["_profileSource"] = ""
        info = pdk_profile.classify_layer(registry, profile, "M1")
        self.assertEqual(info["conductivitySPerM"], 5.8e7)
        generic = pdk_profile.classify_layer(registry, registry["profiles"]["generic"], "M1")
        for key in pdk_profile.ELECTRICAL_PROPERTY_KEYS:
            self.assertNotIn(key, generic)

    def test_marker_layers_are_hidden_non_conductors(self):
        registry = pdk_profile.load_registry()
        profile = copy.deepcopy(BASE_PROFILE)
        profile["rules"] = [{"layers": ["CUT_MARK"], "properties": {"kind": "marker", "routing": True}}]
        pdk_profile._validate_profile(copy.deepcopy(profile), "fixture")
        profile["_profileHash"] = profile["_profileSource"] = ""
        info = pdk_profile.classify_layer(registry, profile, "CUT_MARK")
        self.assertEqual(info["kind"], "marker")
        self.assertFalse(info["routing"])
        self.assertFalse(info["defaultVisible"])
        from trace_rules import CONDUCTOR_KINDS
        self.assertNotIn("marker", CONDUCTOR_KINDS)

    def test_example_profile_carries_fictional_values(self):
        registry = pdk_profile.load_registry()
        example = registry["profiles"]["example-process"]
        self.assertTrue(example["dielectrics"])
        self.assertIn("conductivitySPerM", example["streamLayers"]["11/0"])

    def test_technology_metadata_lifts_stack_and_keeps_descriptor_clean(self):
        contents = json.dumps(BASE_PROFILE).encode("utf-8")
        record = import_stream_layout.profile_payload(copy.deepcopy(BASE_PROFILE), contents, "fixture.json", "explicit", "explicit")
        technology = import_stream_layout.stream_technology_metadata({"provided": False}, record["descriptor"])
        self.assertEqual(technology["substrate"]["resistivityOhmCm"], 10)
        self.assertEqual(technology["dielectrics"][0]["name"], "fixture oxide")
        self.assertNotIn("technologyStack", technology["pdkProfile"])
        plain = dict(BASE_PROFILE)
        plain.pop("dielectrics")
        plain.pop("substrate")
        record = import_stream_layout.profile_payload(plain, json.dumps(plain).encode("utf-8"), "plain.json", "explicit", "explicit")
        technology = import_stream_layout.stream_technology_metadata({"provided": False}, record["descriptor"])
        self.assertNotIn("dielectrics", technology)
        self.assertNotIn("substrate", technology)

    def test_gds_import_end_to_end(self):
        try:
            import gdstk
        except Exception as error:  # pragma: no cover - optional dependency
            if os.environ.get("VL3D_REQUIRE_GDSTK") == "1":
                raise
            self.skipTest("gdstk is not installed (%s)" % error)
        temporary = tempfile.mkdtemp(prefix="vl3d-electrical-")
        try:
            library = gdstk.Library("FIXTURE", unit=1e-6, precision=1e-9)
            top = library.new_cell("TOP")
            top.add(gdstk.rectangle((0, 0), (10, 1), layer=1, datatype=0))
            top.add(gdstk.rectangle((9, 0), (9.2, 0.2), layer=2, datatype=0))
            top.add(gdstk.rectangle((9, 0), (10, 8), layer=3, datatype=0))
            top.add(gdstk.rectangle((9.2, 1), (9.8, 2), layer=4, datatype=0))
            gds = os.path.join(temporary, "fixture.gds")
            library.write_gds(gds)
            profile_path = os.path.join(temporary, "profile.json")
            with open(profile_path, "w") as handle:
                json.dump(BASE_PROFILE, handle)
            output = os.path.join(temporary, "out.json")
            completed = subprocess.run(
                [sys.executable, os.path.join(ROOT, "tools", "import_stream_layout.py"), gds, "--output", output,
                 "--parser", "gdstk", "--pdk-profile", profile_path],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            with open(output) as handle:
                layout = json.load(handle)
            layers = dict((layer["name"], layer) for layer in layout["layers"])
            self.assertEqual(layers["M1"]["conductivitySPerM"], 5.8e7)
            self.assertEqual(layers["V1"]["resistancePerCutOhm"], 1.5)
            self.assertEqual(layers["V1"]["cutSizeUm"], [0.2, 0.25])
            self.assertEqual(layers["M2"]["sheetResistanceOhmSq"], 0.04)
            self.assertEqual(layers["M2"]["electrical"], {"rhoVsWidth": [[0.1, 0.05], [1.0, 0.04]], "note": "synthetic"})
            self.assertEqual(layout["technology"]["electricalExtras"], {"temperatureC": 25, "model": "synthetic"})
            marker = layers["M2_SLOT"]
            self.assertEqual(marker["kind"], "marker")
            self.assertFalse(marker["routing"])
            self.assertFalse(marker["defaultVisible"])
            self.assertEqual(layout["technology"]["substrate"]["epsilonR"], 11.9)
            self.assertEqual(layout["technology"]["dielectrics"][0]["epsilonR"], 3.9)
        finally:
            import shutil
            shutil.rmtree(temporary, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()

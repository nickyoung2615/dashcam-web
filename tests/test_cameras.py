import pathlib, sys, unittest
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
from update_cameras import directions, number


class T(unittest.TestCase):
    def test_directions(self):
        for text, want in {
            "北向南": [180], "北往南": [180], "往南": [180], " 往北": [0], "南向": [180], "南下車道": [180], "北上方向": [0],
            "往北上方向": [0], "西南向東北": [45], "東北向西南": [225], "南北雙向(區間測速)": [0, 180], "東西向": [90, 270],
            "南北": [0, 180], "往東西向": [90, 270], "往南北": [0, 180], "東往西(雙向)": [90, 270], "東往西向": [270],
            "南向北(區間測速) 北向南(區間測速)": [0, 180], "南北雙向兼南下闖紅燈": [0, 180], "北向(區間測速)": [0],
            "介壽路往北": [0], "台15線南北雙向": [0, 180], "南北相向": [0, 180]}.items():
            self.assertEqual(sorted(directions(text) or {}), want, text)
        for text in ("雙向", "往南崁方向", "往台北市", "中山北路上往平鎮", "高鐵北路上雙向", "高鐵南路八段上雙向", "單向", "", "往八德"):
            self.assertIsNone(directions(text), text)

    def test_limit_per_direction(self):
        self.assertEqual(directions("南向60北向70"), {180: 60, 0: 70})
        self.assertEqual(number("60"), 60)


unittest.main()

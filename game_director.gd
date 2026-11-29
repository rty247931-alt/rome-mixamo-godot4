extends Node
## Small story/life-simulation layer for the Roman city prototype.
## Progress is stored locally on the player's device.

var quest_step: int = 0
var coins: int = 0
var _status_label: Label
var _quest_label: Label
var _feedback: String = "ابدأ من السوق وتحدث مع التاجر."
var _arabic_font: FontFile

const QUESTS := [
	{"title": "بداية الحياة في روما", "hint": "اذهب إلى أحد أكشاك السوق وتحدث مع التاجر.", "kind": "stall"},
	{"title": "سر المدينة", "hint": "ابحث عن النافورة وتفاعل معها.", "kind": "fountain"},
	{"title": "وجوه روما", "hint": "تحدث مع أحد سكان المدينة.", "kind": "citizen"}
]

func _ready() -> void:
	add_to_group("game_director")
	_load_progress()
	_build_hud()
	_refresh_hud()

func _build_hud() -> void:
	# The web export downloads this font before importing the project.
	# Keep a fallback so the project can still open when the font is absent locally.
	if ResourceLoader.exists("res://fonts/NotoSansArabic.ttf"):
		_arabic_font = load("res://fonts/NotoSansArabic.ttf") as FontFile

	var layer := CanvasLayer.new()
	layer.name = "GameHUD"
	layer.layer = 20
	add_child(layer)

	var panel := PanelContainer.new()
	panel.position = Vector2(18, 18)
	panel.custom_minimum_size = Vector2(330, 116)
	layer.add_child(panel)

	var style := StyleBoxFlat.new()
	style.bg_color = Color(0.055, 0.075, 0.09, 0.88)
	style.border_color = Color(0.72, 0.56, 0.31, 0.95)
	style.set_border_width_all(2)
	style.set_corner_radius_all(10)
	style.content_margin_left = 14
	style.content_margin_right = 14
	style.content_margin_top = 10
	style.content_margin_bottom = 10
	panel.add_theme_stylebox_override("panel", style)

	var column := VBoxContainer.new()
	column.add_theme_constant_override("separation", 5)
	panel.add_child(column)

	var heading := Label.new()
	heading.text = "روما | يوم جديد"
	_apply_arabic_label(heading)
	heading.add_theme_font_size_override("font_size", 20)
	heading.add_theme_color_override("font_color", Color(0.96, 0.82, 0.56))
	column.add_child(heading)

	_quest_label = Label.new()
	_apply_arabic_label(_quest_label)
	_quest_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_quest_label.add_theme_font_size_override("font_size", 15)
	_quest_label.add_theme_color_override("font_color", Color(0.96, 0.95, 0.88))
	column.add_child(_quest_label)

	_status_label = Label.new()
	_apply_arabic_label(_status_label)
	_status_label.add_theme_font_size_override("font_size", 14)
	_status_label.add_theme_color_override("font_color", Color(0.65, 0.88, 0.72))
	column.add_child(_status_label)

func _apply_arabic_label(label: Label) -> void:
	label.text_direction = Control.TEXT_DIRECTION_RTL
	label.horizontal_alignment = HORIZONTAL_ALIGNMENT_RIGHT
	if _arabic_font:
		label.add_theme_font_override("font", _arabic_font)

func _refresh_hud() -> void:
	if not is_instance_valid(_quest_label):
		return
	if quest_step < QUESTS.size():
		var quest: Dictionary = QUESTS[quest_step]
		_quest_label.text = "المهمة: %s\n%s" % [quest.title, quest.hint]
	else:
		_quest_label.text = "اكتملت المهمة الأولى! استكشف روما وتفاعل مع أهلها."
	_status_label.text = "%s  |  النقود: %d دينار" % [_feedback, coins]

func show_message(message: String) -> void:
	if is_instance_valid(_status_label):
		_feedback = message
	if is_instance_valid(_status_label):
		_status_label.text = "%s  |  %d دينار" % [_feedback, coins]

func handle_world_interaction(kind: String, _actor: Node = null) -> void:
	if quest_step >= QUESTS.size():
		show_message("أهلاً بك في روما! استمر في الاستكشاف")
		return
	var expected: String = str(QUESTS[quest_step].kind)
	if kind != expected:
		var names := {"stall": "السوق", "fountain": "النافورة", "citizen": "أحد السكان"}
		show_message("المهمة الحالية تحتاج إلى: " + str(names.get(expected, "هدف المهمة")))
		return

	match quest_step:
		0:
			show_message("التاجر يرحب بك! الآن زر نافورة الساحة.")
		1:
			show_message("رائع! مياه النافورة تتدفق. تحدث مع أحد السكان.")
		2:
			coins += 50
			show_message("أحسنت! أنهيت أول مهمة وحصلت على 50 دينار.")
	quest_step += 1
	_save_progress()
	_refresh_hud()

func _load_progress() -> void:
	var data := ConfigFile.new()
	if data.load("user://rome_city_save.cfg") == OK:
		quest_step = clampi(int(data.get_value("progress", "quest_step", 0)), 0, QUESTS.size())
		coins = maxi(0, int(data.get_value("progress", "coins", 0)))

func _save_progress() -> void:
	var data := ConfigFile.new()
	data.set_value("progress", "quest_step", quest_step)
	data.set_value("progress", "coins", coins)
	data.save("user://rome_city_save.cfg")

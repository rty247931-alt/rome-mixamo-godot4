extends Node3D
## A simple raycast target for world objects such as stalls and the fountain.

@export_enum("stall", "fountain") var interaction_kind: String = "stall"

func get_interaction_text() -> String:
	if interaction_kind == "fountain":
		return "تفاعل: نافورة الساحة"
	return "تفاعل: تحدث مع تاجر السوق"

func interact(player: Node) -> void:
	var director := get_tree().get_first_node_in_group("game_director")
	if director and director.has_method("handle_world_interaction"):
		director.call("handle_world_interaction", interaction_kind, self)

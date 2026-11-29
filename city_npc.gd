extends CharacterBody3D
## Pedestrian controller: animated waypoint walking with physics and obstacle checks.

@export var move_speed: float = 1.05
@export var pause_time: float = 1.8
@export var turn_speed: float = 7.0
@export var gravity_force: float = 18.0
@export var obstacle_check_distance: float = 0.9

var route: Array[Vector3] = []
var target_index: int = 0
var pause_left: float = 0.0
var animation_player: AnimationPlayer
var walk_clip: StringName = &""
var idle_clip: StringName = &""

func _ready() -> void:
	collision_layer = 4
	collision_mask = 1
	floor_snap_length = 0.25
	var collision := CollisionShape3D.new()
	collision.name = "PedestrianCollision"
	var capsule := CapsuleShape3D.new()
	capsule.radius = 0.32
	capsule.height = 1.75
	collision.shape = capsule
	collision.position.y = 0.88
	add_child(collision)
	animation_player = find_child("AnimationPlayer", true, false) as AnimationPlayer
	if animation_player == null:
		return
	for clip in animation_player.get_animation_list():
		var lower := String(clip).to_lower()
		if walk_clip == &"" and (lower.contains("walk") or lower.contains("run")):
			walk_clip = clip
		if idle_clip == &"" and (lower.contains("idle") or lower.contains("stand")):
			idle_clip = clip
	_play_idle()

func _physics_process(delta: float) -> void:
	if not is_on_floor():
		velocity.y -= gravity_force * delta
	else:
		velocity.y = 0.0
	if route.size() < 2 or pause_left > 0.0:
		if pause_left > 0.0:
			pause_left = maxf(0.0, pause_left - delta)
		velocity.x = move_toward(velocity.x, 0.0, move_speed * 5.0 * delta)
		velocity.z = move_toward(velocity.z, 0.0, move_speed * 5.0 * delta)
		_play_idle()
		move_and_slide()
		return

	var offset := route[target_index] - global_position
	offset.y = 0.0
	if offset.length() < 0.45:
		target_index = (target_index + 1) % route.size()
		pause_left = pause_time
		_play_idle()
		move_and_slide()
		return

	var direction := _avoid_obstacle(offset.normalized())
	velocity.x = direction.x * move_speed
	velocity.z = direction.z * move_speed
	rotation.y = lerp_angle(rotation.y, atan2(direction.x, direction.z), 1.0 - exp(-turn_speed * delta))
	_play_walking()
	move_and_slide()

func _avoid_obstacle(direction: Vector3) -> Vector3:
	var origin := global_position + Vector3.UP * 0.75
	var query := PhysicsRayQueryParameters3D.create(origin, origin + direction * obstacle_check_distance, 1, [get_rid()])
	var hit := get_world_3d().direct_space_state.intersect_ray(query)
	if hit.is_empty():
		return direction
	var left := direction.rotated(Vector3.UP, 0.9)
	var right := direction.rotated(Vector3.UP, -0.9)
	var left_query := PhysicsRayQueryParameters3D.create(origin, origin + left * obstacle_check_distance, 1, [get_rid()])
	var right_query := PhysicsRayQueryParameters3D.create(origin, origin + right * obstacle_check_distance, 1, [get_rid()])
	var left_clear := get_world_3d().direct_space_state.intersect_ray(left_query).is_empty()
	var right_clear := get_world_3d().direct_space_state.intersect_ray(right_query).is_empty()
	if left_clear:
		return left
	if right_clear:
		return right
	return Vector3.ZERO

func _play_walking() -> void:
	if walk_clip != &"":
		_play_clip(walk_clip)

func _play_idle() -> void:
	if idle_clip != &"":
		_play_clip(idle_clip)

func _play_clip(clip: StringName) -> void:
	if animation_player and animation_player.current_animation != clip:
		animation_player.play(clip)

func get_interaction_text() -> String:
	return "تفاعل: تحدث مع أحد سكان روما"

func interact(player: Node) -> void:
	var director := get_tree().get_first_node_in_group("game_director")
	if director and director.has_method("handle_world_interaction"):
		director.call("handle_world_interaction", "citizen", self)

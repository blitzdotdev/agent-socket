# Popup art

`light-seat.webp` / `light-seat@3x.webp` (720×288 / 1080×432 per frame) and `dark-seat.webp` / `dark-seat@3x.webp`
(640×160 / 960×240): 18 frames each, top to bottom, of the plug's path in two parts. Frame 0 is unplugged, frame 8
lined up with the socket (waiting for an agent), frame 17 seated with its light on. The easing is in the frames, so
the popup plays them at an even pace between those three resting frames; while waiting, the plug eases back two
frames and returns. The 2x strips are the 3x render scaled down, picked by `image-set()`.

Rendered in Blender from the Agent Socket design kit (v3, by Palash) with the kit's own scene script (same parts,
materials, lights and camera), with denoising, 96 samples. The frame driver lives with the kit, not in this repo.

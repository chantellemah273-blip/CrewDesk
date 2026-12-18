# CrewDesk × Yaojing · Image and video integration

[简体中文](STUDIO.zh.md)

[Back to Home](../README.md) · [Watch the 15-second preview](media/studio-preview.gif)

**This release makes CrewDesk's Bot and media bridge code available.** [StageDesk (Yaojing)](https://github.com/chantellemah273-blip/StageDesk) is the separately maintained open-source creative workbench. The current repository does not include the workbench service, canvas frontend, ComfyUI, workflows, or model weights.

## Rooftop Movie Night

Suppose Writer has suggested “Lights down. Stars out.” In an office already connected to Yaojing, you can say the following in two separate prompts.

> Draw a landscape poster for rooftop movie night. City lights in the distance, an empty chair in the foreground. Show me the composition first.

> Using the previous image, create a 5-second 16:9 opening. The camera slowly pushes in from behind the chair toward the screen as the string lights come on one by one.

The Bot can hand the task, aspect ratio, and reference assets to the canvas director. The production card shows the workbench status it received. Images and videos on the canvas are generated and stored by the workbench, and CrewDesk displays the results in chat through the bridge. Existing canvases can still be used. If there are multiple reference assets, clearly specify which one to use.

Complex shots can add a **3D stage** as needed. First use a untextured 3D scene to block out character positions and test camera positions and the shot's start and end points, then use reference frames or motion and depth control information with a suitable workflow. Ordinary image generation does not need this step.

## If You Already Have a Compatible Workbench

Configure the actual addresses in CrewDesk's `.env` and restart. The ports below correspond to the local example.

```dotenv
MINIMAX_GATEWAY_URL=http://127.0.0.1:3308
MINIMAX_STUDIO_URL=http://127.0.0.1:3310
```

- `MINIMAX_GATEWAY_URL` is the Yaojing gateway address that the server can reach. It must support the project canvas, director dispatch, generation task, and asset endpoints. Entering a ComfyUI address or a generic model API address directly will not provide these endpoints.
- `MINIMAX_STUDIO_URL` is the canvas frontend address that a browser can open. Chat and call details return to the corresponding project via `/#/canvas/<id>`. When accessed from a phone, a loopback address points to the phone itself, so you need to separately configure a protected frontend that the phone can reach. Do not expose the gateway directly to the public internet.
- When no gateway is configured, a new CrewDesk installation does not provide workbench tools to the model. If an old configuration has `settings.minimaxGatewayUrl` saved, it is also treated as configured. When disabling it, remove both gateway settings.
- After connecting the workbench, you can first ask "What image generation models are available now?" Confirm availability before submitting a small task. Receiving a production card means the task has entered the tracking process. Only after receiving the finished output can you confirm delivery. If the receipt is uncertain, check the canvas first to avoid duplicate submission.

## Preview Notes

The "Rooftop Movie Night" in the preview is a fictional project. The untextured 3D scene comes from Yaojing's 3D previsualization, and the poster and five-second animation were generated programmatically. The demo uses scripted replies and a mock gateway with real CrewDesk result cards. No image or video generation models were used. This preview only demonstrates the workflow. See the [StageDesk model guide](https://github.com/chantellemah273-blip/StageDesk/blob/main/docs/MODEL-RECIPES.md) for setup and check the license of each weight.

[Bridge implementation](../server/minimax-bridge.ts) · [Integration regression tests](../server/minimax-bridge.test.ts) · [Result card](../client/src/components/RenderCard.tsx)

[Download the 15-second teaser with music (MP4)](media/yaojing-preview.mp4)

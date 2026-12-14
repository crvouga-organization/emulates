# Plane REST API (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **33**
- supported by the emulator: **33**
- parity enabled: **33**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `InstallationToken` | `POST /auth/o/token/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListWorkspacePages` | `GET /api/v1/workspaces/{slug}/pages/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetWorkspacePage` | `GET /api/v1/workspaces/{slug}/pages/{page_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ReplaceWorkspacePage` | `PUT /api/v1/workspaces/{slug}/pages/{page_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `UpdateWorkspacePage` | `PATCH /api/v1/workspaces/{slug}/pages/{page_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListProjectPages` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/pages/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetProjectPage` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/pages/{page_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ReplaceProjectPage` | `PUT /api/v1/workspaces/{slug}/projects/{project_id}/pages/{page_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `UpdateProjectPage` | `PATCH /api/v1/workspaces/{slug}/projects/{project_id}/pages/{page_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListCollections` | `GET /api/v1/workspaces/{slug}/collections/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListCollectionPages` | `GET /api/v1/workspaces/{slug}/collections/{collection_id}/pages/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetWorkspaceAsset` | `GET /api/v1/workspaces/{slug}/assets/{asset_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `DownloadWorkspaceAsset` | `GET /mock-storage/plane/{slug}/{asset_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListAttachments` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/attachments/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CreateAttachment` | `POST /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/attachments/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ConfirmAttachment` | `PATCH /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/attachments/{asset_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `UploadAttachment` | `POST /__admin/blobs/plane/uploads` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListWorkItems` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/work-items/` | ✅ supported | ✅ |  |
| `CreateWorkItem` | `POST /api/v1/workspaces/{slug}/projects/{project_id}/work-items/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetWorkItem` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/` | ✅ supported | ✅ |  |
| `UpdateWorkItem` | `PATCH /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListComments` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/comments/` | ✅ supported | ✅ |  |
| `CreateComment` | `POST /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/comments/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListLinks` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/links/` | ✅ supported | ✅ |  |
| `CreateLink` | `POST /api/v1/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/links/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListStates` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/states/` | ✅ supported | ✅ |  |
| `ListLabels` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/labels/` | ✅ supported | ✅ |  |
| `CreateLabel` | `POST /api/v1/workspaces/{slug}/projects/{project_id}/labels/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListCycles` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/cycles/` | ✅ supported | ✅ |  |
| `CreateCycle` | `POST /api/v1/workspaces/{slug}/projects/{project_id}/cycles/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListCycleWorkItems` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/cycles/{cycle_id}/cycle-issues/` | ✅ supported | ✅ |  |
| `AddCycleWorkItems` | `POST /api/v1/workspaces/{slug}/projects/{project_id}/cycles/{cycle_id}/cycle-issues/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListWorkItemTypes` | `GET /api/v1/workspaces/{slug}/projects/{project_id}/work-item-types/` | ✅ supported | ✅ |  |

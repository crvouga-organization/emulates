# emulates/step-functions

> **AWS Step Functions emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/step-functions).

Stateful AWS Step Functions emulator for the official SFN SDK v3 client. It interprets Amazon States Language (JSONPath) definitions — Task, Pass, Choice, Wait, Succeed and Fail, with Retry and Catch — and dispatches Lambda and SQS Task states to callbacks you inject. It also keeps scripted executions, callback tokens, stop requests, ordered history, pagination and shared-clock timing, all without contacting AWS.

## Install

```bash
npm install -D emulates
```

ESM only. Node 22+ or Bun 1.2+.

## Usage

Point the SFN client's `endpoint` option at the emulator. Fixture SigV4 credentials are accepted.

```ts
import { DescribeExecutionCommand, SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn"
import { createServer } from "emulates/step-functions/server"

// Test setup: start the emulator with a scripted state machine and point the SDK's endpoint at it.
const server = await createServer({
  stateMachines: [
    {
      name: "jobs",
      scripted: { status: "SUCCEEDED", output: '{"ok":true}', afterMs: 1000 },
    },
  ],
})
const sfn = new SFNClient({
  endpoint: server.url,
  region: "us-east-1",
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})

// Application code: the SFN SDK calls it already makes.
const { executionArn } = await sfn.send(
  new StartExecutionCommand({
    stateMachineArn: "arn:aws:states:us-east-1:000000000000:stateMachine:jobs",
    input: JSON.stringify({ id: 1 }),
  }),
)

// Test control: move the emulator clock past the script's `afterMs` instead of sleeping.
await fetch(`${server.url}/__admin/clock`, { method: "POST", body: JSON.stringify({ advance: 1000 }) })

const execution = await sfn.send(new DescribeExecutionCommand({ executionArn }))
console.log(execution.status, execution.output) // SUCCEEDED {"ok":true}

await server.close()
```

Supported operations are CreateStateMachine, DescribeStateMachine, ListStateMachines, DeleteStateMachine, StartExecution, DescribeExecution, StopExecution, GetExecutionHistory, SendTaskSuccess, SendTaskFailure, and SendTaskHeartbeat. Running executions are idempotent by state-machine ARN, name, and exact input. Closed-name reuse and conflicting running input return ExecutionAlreadyExists. JSON input/output remain strings at the wire.

### Interpreting ASL definitions

A state machine with a `definition` and no `scripted` or `taskToken` is interpreted. Register it with `CreateStateMachine` (needs `name`, `roleArn` and `definition`), `POST /__admin/state-machines` (`definition` may be a JSON string or object), or the `stateMachines` option. Definitions are validated when registered: malformed JSON (`INVALID_JSON_DESCRIPTION`), a missing `StartAt` or `States` (`SCHEMA_VALIDATION_FAILED`), and a `StartAt`, `Next`, `Default` or `Catch[].Next` that names no state (`MISSING_TRANSITION_TARGET`) answer `InvalidDefinition` with an `Invalid State Machine Definition: '…'` message. The admin route answers `400 { error: { type: "InvalidDefinition", message } }`.

Lambda and SQS Task states run through callbacks you inject. Step Functions does not import the other emulators.

```ts
import { createRuntime } from "emulates/step-functions"

const sfn = createRuntime({
  // `lambdaInvoker(lambdaRuntime)` from the Lambda emulator has this shape; so can a test double.
  invokeLambda: async ({ functionName, payload, invocationType }) => ({
    statusCode: 200,
    payload: { ok: true, functionName, payload },
    // functionError: "Unhandled" fails the Task (see below)
  }),
  sendSqsMessage: async ({ queueUrl, messageBody }) => ({
    messageId: "msg-1",
    md5OfMessageBody: "…",
  }),
  // Any other Resource, keyed by its exact ARN. Throw `new TaskFailure(error, cause)` to fail it.
  taskHandlers: { "arn:aws:states:::dynamodb:putItem": async ({ parameters }) => ({}) },
})
```

| Resource | Dispatched to | Task result | History events |
| --- | --- | --- | --- |
| `arn:aws:states:::lambda:invoke` | `invokeLambda({ functionName: FunctionName[:Qualifier], payload: Payload ?? {}, invocationType? })` | `{ ExecutedVersion, Payload, SdkHttpMetadata, SdkResponseMetadata, StatusCode }` | `TaskScheduled`/`TaskStarted`/`TaskSucceeded`/`TaskFailed`, resourceType `lambda`, resource `invoke` |
| `arn:aws:lambda:<region>:<account>:function:<name>[:qualifier]` (what CDK emits for `LambdaInvoke` with `payloadResponseOnly: true`) | `invokeLambda({ functionName: <the ARN>, payload: <effective input> })` | the function's payload itself | `LambdaFunctionScheduled`/`Started`/`Succeeded`/`Failed` |
| `arn:aws:states:::sqs:sendMessage` | `sendSqsMessage({ queueUrl, messageBody, messageAttributes?, messageGroupId?, messageDeduplicationId?, delaySeconds? })`. A non-string `MessageBody` is sent as JSON text. | `{ MD5OfMessageBody, MessageId, SequenceNumber?, SdkHttpMetadata, SdkResponseMetadata }` | `Task*`, resourceType `sqs`, resource `sendMessage` |
| any key of `taskHandlers` (checked first) | `handler({ resource, parameters, stateName, executionArn })` | whatever the handler resolves | `Task*`, with resourceType/resource taken from `arn:aws:states:::<type>:<resource>` |

- When a Lambda answers with `functionError`, the Task fails. `Error` is the payload's `errorType`, or `Lambda.Unknown` when it has none, and `Cause` is the payload as JSON text.
- When `invokeLambda` throws, the Task fails with `Lambda.<error.name>`, or `Lambda.ServiceException` for a plain `Error`. When `sendSqsMessage` throws, it fails with `SQS.<error.name>`, or `SQS.AmazonSQSException`. When a task handler throws, it fails with `error.name`, or `States.TaskFailed` for a plain `Error`. `TaskFailure(error, cause)` sets the error and cause exactly, wherever it is thrown.
- With no dispatcher for a resource, or with an unsupported resource such as `.sync` or `.waitForTaskToken`, the execution fails with `States.Runtime`. The cause names the missing option: `emulates has no invokeLambda dispatcher for Task resource '…'`. The emulator never makes up a successful result.

#### Dispatching to sibling emulators over HTTP

Under `emulates serve` or a fleet, no callback can be passed in. Instead, point the served emulator at the Lambda and SQS emulators (or any Lambda- or SQS-compatible endpoint):

| Flag | Env (used when the flag is absent) | Effect |
| --- | --- | --- |
| `--lambda-endpoint <url>` | `EMULATES_LAMBDA_ENDPOINT` | Lambda Task states call `POST <url>/2015-03-31/functions/<FunctionName>/invocations` |
| `--sqs-endpoint <url>` | `EMULATES_SQS_ENDPOINT` | `sqs:sendMessage` Task states call `SendMessage` over AWS JSON 1.0 at `POST <url>/` |

```sh
emulates-step-functions serve --lambda-endpoint http://127.0.0.1:8928 --sqs-endpoint http://127.0.0.1:8813
```

In process, the same dispatchers are exported:

```ts
import { createRuntime, httpLambdaInvoker, httpSqsSender } from "emulates/step-functions"

const sfn = createRuntime({
  invokeLambda: httpLambdaInvoker("http://127.0.0.1:8928", { namespace: "tenant-a" }),
  sendSqsMessage: httpSqsSender("http://127.0.0.1:8813"),
})
```

- `httpLambdaInvoker(endpoint, { namespace?, fetch? })` sends `X-Amz-Invocation-Type` (default `RequestResponse`) and the payload as JSON. It resolves `{ statusCode, payload, functionError? }`, where `payload` is the parsed JSON body (`undefined` when empty) and `functionError` is the `X-Amz-Function-Error` header.
- `httpSqsSender(endpoint, { namespace?, fetch? })` sends `{ QueueUrl, MessageBody, MessageAttributes?, MessageGroupId?, MessageDeduplicationId?, DelaySeconds? }` with `x-amz-target: AmazonSQS.SendMessage`. The queue is the one the Task's `QueueUrl` names. It resolves `{ messageId, md5OfMessageBody, sequenceNumber? }`.
- A non-2xx answer rejects with an `Error` whose `name` is the AWS error code, taken from the `x-amzn-errortype` header, then the body's `__type`, then its `Type`. A `prefix#Code` or `Code:detail` value is cut down to `Code`. So an unknown function fails the Task with `Lambda.ResourceNotFoundException`, and a missing queue on the SQS emulator fails it with `SQS.AWS.SimpleQueueService.NonExistentQueue`.
- Namespaces: the sibling answers from its default namespace. Pass `namespace` to the helper to send `x-emulates-namespace`. The served flags always use the default namespace.

Supported language features:

- Input and output processing: `InputPath`, `Parameters` (`"key.$"` data paths, `$$` context-object paths for `Execution`, `State` and `StateMachine`, and intrinsic calls), `ResultSelector`, `ResultPath` (`$` replaces the input, `$.a.b` merges into a copy of it, `null` discards the result) and `OutputPath`. Pass also supports `Result`.
- Paths: `$`, `.name`, `['name']` and `[index]`.
- Intrinsic functions: `States.Format`, `StringToJson`, `JsonToString`, `Array`, `ArrayLength`, `ArrayGetItem`, `ArrayContains`, `ArrayRange`, `ArrayUnique`, `ArrayPartition`, `StringSplit`, `MathAdd`, `Base64Encode`, `Base64Decode` and `UUID`. The UUID is deterministic for a seed. Any other intrinsic, such as `States.Hash` or `States.MathRandom`, fails the execution with `States.Runtime` and the cause names it.
- Choice rules: `String*`, `Numeric*` and `Timestamp*` with `Equals`, `LessThan`, `GreaterThan`, `LessThanEquals` and `GreaterThanEquals`, plus each `…Path` variant. Also `BooleanEquals[Path]`, `StringMatches`, `IsPresent`, `IsNull`, `IsString`, `IsNumeric`, `IsBoolean`, `IsTimestamp`, `And`, `Or`, `Not` and `Default`. When no rule matches and there is no `Default`, the execution fails with `States.NoChoiceMatched`.
- Wait states: `Seconds`, `SecondsPath`, `Timestamp` and `TimestampPath`. The execution parks until the shared clock reaches the deadline, so `POST /__admin/clock` or `clock.advance()` moves it on with no sleeping.
- Retry: the first retrier whose `ErrorEquals` matches decides the retry, with `IntervalSeconds` (default 1), `BackoffRate` (default 2), `MaxAttempts` (default 3; 0 means never retry) and `MaxDelaySeconds`. Retries wait on the shared clock. `States.ALL` matches any error, `States.TaskFailed` matches any error except `States.Timeout`, and neither matches `States.Runtime`.
- Catch: the first matching catcher places `{ Error, Cause }` at its `ResultPath` (default `$`) on the state's raw input, then moves to its `Next`.
- Fail states: `Error`, `Cause`, `ErrorPath` and `CausePath`.
- History records the AWS event types: `ExecutionStarted`, `<Type>StateEntered`/`<Type>StateExited`, `Task*` or `LambdaFunction*`, and `ExecutionSucceeded`/`ExecutionFailed`. Each event has a sequential `id` and `previousEventId`, plus `executionStartedEventDetails`, `stateEnteredEventDetails`, `stateExitedEventDetails`, `taskScheduledEventDetails` and the other `*EventDetails` fields shaped like the SDK's `HistoryEvent`. A retried Task logs `TaskScheduled`/`TaskStarted`/`TaskFailed` for each attempt inside a single `TaskStateEntered`/`TaskStateExited`. A caught failure logs `TaskFailed` and then `TaskStateExited`. An uncaught failure goes straight to `ExecutionFailed`, and a Fail state logs `FailStateEntered` and then `ExecutionFailed`.
- `DescribeExecution` reports `status`, `output`, `error`, `cause` and `stopDate` as the interpreter sets them.

**Best guess, not oracle-verified.** These have not been checked with live parity and come from reading the AWS documentation:

- Timing: `StartExecution` runs the interpreter until the execution finishes or parks on a Wait or Retry, then answers, so a run with no waits is already finished when it returns. AWS answers first and runs asynchronously.
- Error text: the exact wording of `InvalidDefinition` and `States.Runtime` causes. The `States.Runtime` cause for path failures (`The JSONPath '…' specified for the field '….$' could not be found in the input '…'`). `States.IntrinsicFailure` for bad intrinsic arguments. `States.NoChoiceMatched` with the cause `No Matches! Input: …`.
- Error names: the mapping of thrown dispatcher errors to `Lambda.*` and `SQS.*`.
- Result metadata: the `SdkHttpMetadata` headers on `lambda:invoke` and `sqs:sendMessage` results.
- Missing Lambda payload: `Payload` absent on `lambda:invoke` is sent as `{}`.
- Lambda payloads are passed through as already-decoded JSON values, with no byte or base64 handling.
- A caught Task error records `TaskStateExited` before the catcher's `Next`.

### Admin and deterministic controls

- `GET/POST /__admin/state-machines` lists or registers state machines (ASL `definition`, `scripted`, or `taskToken`).
- `GET /__admin/executions` inspects executions with task tokens redacted.
- `GET /__admin/executions/:arn/task-token` retrieves a local callback token.
- `POST /__admin/executions/:arn/transition` deterministically moves a running execution to SUCCEEDED, FAILED, TIMED_OUT, or ABORTED.
- Scripted machines transition when the shared clock reaches `afterMs`; no polling sleep is necessary. A machine with `scripted` or `taskToken` keeps that behaviour even if it also has a `definition`, which is then a fixture only.
- Interpreted Wait states and Retry back-off resume when the shared clock reaches their deadline. The next DescribeExecution, GetExecutionHistory or StopExecution call moves the run forward.
- Fault presets are `throttled` and `unavailable`.

The shared runtime also supplies reset, timeline, journal, metrics, faults, and namespace isolation through `x-emulates-namespace`, `/__admin/ns/<name>`, or SigV4 access-key mappings.

### Deliberately not modelled

- `Parallel` and `Map` states, including Distributed Map. The definition is accepted, but reaching one fails the execution with `States.Runtime`: `emulates does not interpret Map states`.
- The JSONata query language (`QueryLanguage: "JSONata"`) and variables (`Assign`, `Arguments`, `Output`). Executions fail with `States.Runtime`.
- `.sync` and `.waitForTaskToken` integration patterns, Activities, and any AWS SDK integration not given through `taskHandlers`.
- `TimeoutSeconds` and `HeartbeatSeconds`, on the state machine or a Task, so no `States.Timeout` and no `States.HeartbeatTimeout`. `JitterStrategy: FULL` is treated as `NONE` to stay deterministic.
- JSONPath filters, wildcards and recursive descent.
- Express Workflows. They are accepted and run with Standard semantics.
- Versions, aliases, redrive, IAM evaluation, CloudWatch delivery, payload size limits (`States.DataLimitExceeded`), production retention limits, dashboards and billing.

## API

- `StepFunctionsAPI`, `StepFunctionsAPIOptions`, `StateMachineSeed`: handler and fixtures.
- `InvokeLambda`, `SendSqsMessage`, `TaskHandler`, `TaskHandlerInput`, `TaskDispatchers`, `TaskFailure`: Task dispatch injection.
- `httpLambdaInvoker`, `httpSqsSender`, `HttpDispatchOptions`: Task dispatchers that call a Lambda or SQS endpoint over HTTP.
- `parseDefinition`, `Definition`, `DefinitionError`, `StatesError`, `SUPPORTED_INTRINSICS`: ASL validation and errors.
- `Execution`, `ExecutionCursor`, `ExecutionStatus`, `HistoryEvent`, `StateMachine`: durable workflow state.
- `createRuntime`, `StepFunctionsRuntime`, `StepFunctionsRuntimeOptions`: full emulates runtime.
- `STEP_FUNCTIONS_NAMESPACE`, `STEP_FUNCTIONS_PRESETS`, `accessKeyCredential`: constants and controls.
- `document`, `operationIds`, `supportedOperationIds`: generated OpenAPI metadata.
- `createServer`, `StepFunctionsServerOptions`, `DEFAULT_PORT`, `serveTarget`, `dispatchEndpoints` from `./server`: Node HTTP adapter and CLI integration.

Official oracle: [AWS Step Functions API Reference](https://docs.aws.amazon.com/step-functions/latest/apireference/Welcome.html).

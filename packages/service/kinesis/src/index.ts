import {
  AwsError,
  type AwsInput,
  type AwsOperation,
  AwsProtocolAPI,
  type AwsProtocolOptions,
  awsList,
  awsMd5,
  awsPage,
  awsParseXml,
  awsRecord,
  awsRequired,
  awsXml,
  fromBase64,
  toBase64,
} from "@crvouga/emulates-service"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"

export type { Runtime, RuntimeOptions } from "./runtime.js"
export { createRuntime } from "./runtime.js"
export { document, operationIds, supportedOperationIds }
export type APIOptions = AwsProtocolOptions

/** How many hash keys there are: a partition key's is its MD5, read as a number. */
const HASH_KEYS = 1n << 128n

type Shard = {
  ShardId: string
  ParentShardId?: string
  AdjacentParentShardId?: string
  HashKeyRange: { StartingHashKey: string; EndingHashKey: string }
  /** A shard that resharding closed has an end. */
  SequenceNumberRange: { StartingSequenceNumber: string; EndingSequenceNumber?: string }
}

const shardCount = (value: unknown): number => {
  const count = Number(value)
  if (!Number.isInteger(count) || count < 1 || count > 10000)
    throw new AwsError("InvalidArgumentException", "Invalid ShardCount")
  return count
}

/** Shards that split the hash keys evenly, numbered from `first` on. */
const evenShards = (count: number, first = 0, since = 1): Shard[] =>
  Array.from({ length: count }, (_, index) => ({
    ShardId: `shardId-${String(first + index).padStart(12, "0")}`,
    HashKeyRange: {
      StartingHashKey: String((HASH_KEYS * BigInt(index)) / BigInt(count)),
      EndingHashKey: String((HASH_KEYS * BigInt(index + 1)) / BigInt(count) - 1n),
    },
    SequenceNumberRange: { StartingSequenceNumber: String(since) },
  }))

/** Which of `count` even shards a hash key belongs to. */
const placeOf = (hash: bigint, count: number): number =>
  Number(((hash + 1n) * BigInt(count) - 1n) / HASH_KEYS)

/** Every shard of a stream, closed ones first. They are written down once it is resharded. */
const shardsOf = (stream: AwsInput): Shard[] =>
  (stream.Shards as Shard[] | undefined) ?? evenShards(Number(stream.ShardCount))
/** Where records are that were stored before a record had a shard. */
const FIRST_SHARD = "shardId-000000000000"
const isOpen = ({ SequenceNumberRange }: Shard): boolean =>
  SequenceNumberRange.EndingSequenceNumber === undefined

/** Close the open shards after the last record, and open `count` new ones on the same hash keys. */
const reshard = (stream: AwsInput, count: number): Shard[] => {
  const [all, last] = [shardsOf(stream), Number(stream.Sequence)]
  const closing = all.filter(isOpen)
  const parent = (hash: string) => closing[placeOf(BigInt(hash), closing.length)] as Shard
  return [
    ...all.map((shard) => {
      if (!isOpen(shard)) return shard
      const { StartingSequenceNumber } = shard.SequenceNumberRange
      const EndingSequenceNumber = String(Math.max(Number(StartingSequenceNumber), last))
      return { ...shard, SequenceNumberRange: { StartingSequenceNumber, EndingSequenceNumber } }
    }),
    ...evenShards(count, all.length, last + 1).map((shard) => {
      const from = parent(shard.HashKeyRange.StartingHashKey).ShardId
      const to = parent(shard.HashKeyRange.EndingHashKey).ShardId
      return {
        ...shard,
        ParentShardId: from,
        ...(from === to ? {} : { AdjacentParentShardId: to }),
      }
    }),
  ]
}

const hashKeyOf = (item: AwsInput, partitionKey: string): bigint => {
  const given = item.ExplicitHashKey
  if (given === undefined || given === null) return BigInt(`0x${awsMd5(partitionKey)}`)
  if (/^(0|[1-9]\d{0,38})$/.test(String(given)) && BigInt(String(given)) < HASH_KEYS)
    return BigInt(String(given))
  throw new AwsError(
    "InvalidArgumentException",
    `Invalid ExplicitHashKey. ExplicitHashKey must be in the range: [0, 2^128-1]. Specified value was ${given}`,
  )
}

/**
 * Where a shard iterator reads on: behind the record numbered `after`. The iterator itself says
 * it, so reading a stream leaves nothing behind.
 */
type Position = {
  stream: string
  /** When the stream was created, since another one can have its name by now. */
  created: number
  shard: string
  after: number
  expires: number
}
const ITERATOR_LIFE_MS = 300_000

const iteratorAt = (position: Position): string =>
  toBase64(new TextEncoder().encode(JSON.stringify(position)))
const positionOf = (iterator: string): Position => {
  try {
    const { stream, created, shard, after, expires } = awsRecord(
      JSON.parse(new TextDecoder().decode(fromBase64(iterator))),
    )
    if (typeof stream === "string" && typeof shard === "string" && typeof created === "number")
      if (typeof after === "number" && typeof expires === "number")
        return { stream, created, shard, after, expires }
  } catch {}
  throw invalidIterator()
}
const invalidIterator = () => new AwsError("InvalidArgumentException", "Invalid ShardIterator.")

export class KinesisAPI extends AwsProtocolAPI {
  constructor(options: APIOptions = {}) {
    super("kinesis", options)
  }
  dispatch({ operation, input }: AwsOperation): unknown {
    if (
      ![
        "CreateStream",
        "DeleteStream",
        "ListStreams",
        "DescribeStream",
        "DescribeStreamSummary",
        "PutRecord",
        "PutRecords",
        "GetShardIterator",
        "GetRecords",
        "ListShards",
        "UpdateShardCount",
        "AddTagsToStream",
        "RemoveTagsFromStream",
        "ListTagsForStream",
      ].includes(operation)
    )
      return this.unsupported(operation)
    const streams = this.collection("streams"),
      records = this.collection("records")
    if (operation === "CreateStream") {
      const name = awsRequired(input, "StreamName")
      if (streams.has(name)) throw new AwsError("ResourceInUseException", "Stream already exists")
      const count = shardCount(input.ShardCount ?? 1)
      streams.insert(name, {
        StreamName: name,
        StreamARN: this.arn("stream/", name, "kinesis"),
        StreamStatus: "ACTIVE",
        StreamCreationTimestamp: this.now() / 1000,
        RetentionPeriodHours: 24,
        ShardCount: count,
        Tags: {},
        Sequence: 0,
      })
      return {}
    }
    if (operation === "ListStreams") {
      const names = streams
        .view({ order: "oldest" })
        .map(({ id }) => id)
        .filter(
          (name) =>
            !input.ExclusiveStartStreamName || name > String(input.ExclusiveStartStreamName),
        )
      const page = awsPage(names, input, "NextToken", "Limit")
      return {
        StreamNames: page.items,
        HasMoreStreams: Boolean(page.token),
        ...(page.token ? { NextToken: page.token } : {}),
      }
    }
    if (operation === "GetRecords") {
      const position = positionOf(awsRequired(input, "ShardIterator"))
      if (position.expires < this.now())
        throw new AwsError("ExpiredIteratorException", "Iterator expired")
      const limit = Number(input.Limit ?? 10000)
      if (!Number.isInteger(limit) || limit < 1 || limit > 10000)
        throw new AwsError("InvalidArgumentException", "Limit must be between 1 and 10000")
      const stream = this.get("streams", position.stream)
      const sequence = Number(stream.Sequence)
      // A stream that was reset, or taken back to an earlier state, knows nothing of this place.
      if (position.created !== stream.StreamCreationTimestamp || position.after > sequence)
        throw invalidIterator()
      const shard = this.shard(stream, position.shard)
      const last = Number(shard.SequenceNumberRange.EndingSequenceNumber ?? sequence)
      const found: AwsInput[] = []
      let { after } = position
      let waiting = false
      for (let at = after + 1; at <= last; at++) {
        const record = records.get(`${position.stream}:${at}`)
        if (!record || (record.ShardId ?? FIRST_SHARD) !== shard.ShardId) continue
        if (found.length === limit) {
          waiting = true
          break
        }
        const { Data, PartitionKey, SequenceNumber, ApproximateArrivalTimestamp } = record
        found.push({ Data, PartitionKey, SequenceNumber, ApproximateArrivalTimestamp })
        after = at
      }
      // What is left of the stream belongs to other shards.
      if (!waiting) after = Math.max(after, last)
      const expires = this.now() + ITERATOR_LIFE_MS
      const behind = this.now() - Number(found.at(-1)?.ApproximateArrivalTimestamp) * 1000
      return {
        Records: found,
        NextShardIterator:
          waiting || isOpen(shard) ? iteratorAt({ ...position, after, expires }) : null,
        MillisBehindLatest: waiting ? Math.max(1, Math.round(behind)) : 0,
      }
    }
    const name = String(
        input.StreamName ??
          String(input.StreamARN ?? "")
            .split("/")
            .at(-1) ??
          "",
      ),
      stream = this.get("streams", name)
    const { Shards: _shards, ...described } = stream
    if (operation === "DeleteStream") {
      streams.delete(name)
      for (const row of records.view({ where: (item) => item.StreamName === name }))
        records.delete(row.id)
      return {}
    }
    if (operation === "DescribeStream")
      return {
        StreamDescription: {
          ...described,
          Shards: shardsOf(stream),
          HasMoreShards: false,
          EnhancedMonitoring: [{ ShardLevelMetrics: [] }],
        },
      }
    if (operation === "DescribeStreamSummary")
      return {
        StreamDescriptionSummary: {
          ...described,
          OpenShardCount: stream.ShardCount,
          EnhancedMonitoring: [{ ShardLevelMetrics: [] }],
        },
      }
    if (operation === "ListShards") return { Shards: shardsOf(stream) }
    if (operation === "GetShardIterator") {
      const position: Position = {
        stream: name,
        created: Number(stream.StreamCreationTimestamp),
        shard: this.shard(stream, awsRequired(input, "ShardId")).ShardId,
        after: this.startOf(stream, input),
        expires: this.now() + ITERATOR_LIFE_MS,
      }
      return { ShardIterator: iteratorAt(position) }
    }
    let open: Shard[] | undefined
    const put = (item: AwsInput) => {
      const data = awsRequired(item, "Data"),
        key = awsRequired(item, "PartitionKey")
      atob(data)
      const hash = hashKeyOf(item, key)
      const prior = this.get("streams", name),
        sequence = Number(prior.Sequence) + 1
      open ??= shardsOf(prior).filter(isOpen)
      const ShardId = open[placeOf(hash, open.length)]?.ShardId
      streams.update(name, { ...prior, Sequence: sequence })
      const record = {
        Data: data,
        PartitionKey: key,
        StreamName: name,
        ShardId,
        SequenceNumber: String(sequence),
        ApproximateArrivalTimestamp: this.now() / 1000,
      }
      records.insert(`${name}:${sequence}`, record)
      return { SequenceNumber: String(sequence), ShardId }
    }
    if (operation === "PutRecord") return put(input)
    if (operation === "PutRecords") {
      const result = awsList(input.Records)
        .map(awsRecord)
        .map((item) => {
          try {
            return put(item)
          } catch (error) {
            return { ErrorCode: "InvalidArgumentException", ErrorMessage: String(error) }
          }
        })
      return {
        Records: result,
        FailedRecordCount: result.filter((item) => "ErrorCode" in item).length,
      }
    }
    if (operation === "UpdateShardCount") {
      const target = shardCount(input.TargetShardCount)
      streams.update(name, { ...stream, ShardCount: target, Shards: reshard(stream, target) })
      return {
        StreamName: name,
        CurrentShardCount: stream.ShardCount,
        TargetShardCount: target,
      }
    }
    if (operation === "ListTagsForStream")
      return {
        Tags: Object.entries(awsRecord(stream.Tags)).map(([Key, Value]) => ({ Key, Value })),
        HasMoreTags: false,
      }
    if (operation === "AddTagsToStream" || operation === "RemoveTagsFromStream") {
      const tags = { ...awsRecord(stream.Tags), ...awsRecord(input.Tags) }
      for (const key of awsList(input.TagKeys).map(String)) delete tags[key]
      streams.update(name, { ...stream, Tags: tags })
      return {}
    }
    return this.unsupported(operation)
  }
  /** The number of the record that a new shard iterator starts behind. */
  private startOf(stream: AwsInput, input: AwsInput): number {
    const type = awsRequired(input, "ShardIteratorType")
    const last = Number(stream.Sequence)
    if (type === "TRIM_HORIZON") return 0
    if (type === "LATEST") return last
    if (type === "AT_TIMESTAMP") {
      const from = Number(input.Timestamp)
      if (Number.isNaN(from))
        throw new AwsError("InvalidArgumentException", "AT_TIMESTAMP needs a Timestamp")
      const [first] = this.collection("records").view({
        order: "oldest",
        where: ({ StreamName, ApproximateArrivalTimestamp }) =>
          StreamName === stream.StreamName && Number(ApproximateArrivalTimestamp) >= from,
      })
      return first ? Number(first.value.SequenceNumber) - 1 : last
    }
    if (type !== "AT_SEQUENCE_NUMBER" && type !== "AFTER_SEQUENCE_NUMBER")
      throw new AwsError("InvalidArgumentException", `Invalid ShardIteratorType ${type}`)
    const start = awsRequired(input, "StartingSequenceNumber")
    const after = type === "AT_SEQUENCE_NUMBER" ? Number(start) - 1 : Number(start)
    if (Number.isInteger(after) && after >= 0 && after <= last) return after
    throw new AwsError(
      "InvalidArgumentException",
      `StartingSequenceNumber ${start} is invalid because it did not come from this stream.`,
    )
  }
  private shard(stream: AwsInput, id: string): Shard {
    const shard = shardsOf(stream).find(({ ShardId }) => ShardId === id)
    if (shard) return shard
    throw new AwsError(
      "ResourceNotFoundException",
      `Shard ${id} in stream ${stream.StreamName} under account ${this.accountId} does not exist`,
    )
  }
}

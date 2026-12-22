import {
  Collection,
  type CollectionIndex,
  compareUtf8,
  IdSequence,
} from "@crvouga/emulates-service"
import type { SqliteClient } from "@crvouga/emulates-sqlite"

export type SqsQueue = {
  name: string
  url: string
  arn: string
  attributes: Record<string, string>
  createdAt: number
  modifiedAt?: number
  tags?: Record<string, string>
  sequence?: number
  lastPurgeAt?: number
}
export type SqsMessageAttribute = { DataType: string; StringValue?: string; BinaryValue?: string }
export type SqsMessage = {
  id: string
  queue: string
  body: string
  md5: string
  sentAt: number
  visibleAt: number
  receiveCount: number
  firstReceivedAt?: number
  receiptHandle?: string
  /** Handles from earlier receives of this message, superseded by `receiptHandle`. */
  staleReceiptHandles?: string[]
  messageAttributes: Record<string, SqsMessageAttribute>
  groupId?: string
  deduplicationId?: string
  sequenceNumber?: string
  /** ARN of the queue whose redrive policy moved this message to its dead-letter queue. */
  deadLetterQueueSourceArn?: string
}
export type SqsDeduplication = {
  queue: string
  id: string
  messageId: string
  expiresAt: number
  sequenceNumber?: string
}

/** What decides over a message. Kept at hand for every one, so without the body. */
export type SqsStanding = {
  [Field in
    | "queue"
    | "sentAt"
    | "visibleAt"
    | "receiveCount"
    | "groupId"
    | "receiptHandle"
    | "staleReceiptHandles"]: SqsMessage[Field]
}

export class SqsState {
  readonly queues: Collection<SqsQueue>
  readonly messages: Collection<SqsMessage>
  readonly deduplications: Collection<SqsDeduplication>
  readonly ids: IdSequence
  private readonly byQueue: CollectionIndex<SqsMessage, SqsStanding>
  /** The deduplications by the time they end. */
  readonly expiries: CollectionIndex<SqsDeduplication, number>
  constructor(sqlite: SqliteClient, namespace: string) {
    this.queues = new Collection(sqlite, namespace, "sqs_queues")
    this.messages = new Collection(sqlite, namespace, "sqs_messages")
    this.deduplications = new Collection(sqlite, namespace, "sqs_deduplications")
    this.ids = new IdSequence(sqlite, namespace, "sqs")
    this.byQueue = this.messages.index<SqsStanding>({
      key: ({ queue, sentAt, visibleAt, receiveCount, groupId, ...message }) => ({
        queue,
        sentAt,
        visibleAt,
        receiveCount,
        groupId,
        receiptHandle: message.receiptHandle,
        staleReceiptHandles: message.staleReceiptHandles,
      }),
      order: (a, b) => compareUtf8(a.queue, b.queue),
    })
    this.expiries = this.deduplications.index({
      key: ({ expiresAt }) => expiresAt,
      order: (a, b) => a - b,
    })
  }
  /** A queue's messages in the order they are due for delivery. */
  messagesIn(queue: string) {
    return this.byQueue.matching((at) => compareUtf8(at.queue, queue))
  }
  /**
   * Write a message back to its queue. A FIFO queue delivers in the order things were sent, so
   * there it keeps its place; in a standard queue it goes behind the ones that still wait.
   */
  putBack(message: SqsMessage): void {
    if (message.queue.endsWith(".fifo")) this.messages.update(message.id, message)
    else this.messages.insert(message.id, message)
  }
  /** Empty a queue, and say how many messages it held. */
  drain(queue: string): number {
    const held = this.messagesIn(queue)
    for (const { id } of held) this.messages.delete(id)
    return held.length
  }
}

export interface KeyMetadataRequestPayload {
  connectionId: string
  keys: string[]
}

export interface KeyMetadata {
  key: string
  exists: boolean
  type: string | null
  ttlSeconds: number | null
  memoryBytes: number | null
  elementCount: number | null
}

export interface KeyMetadataFulfilledPayload {
  connectionId: string
  keys: KeyMetadata[]
}

export interface KeyMetadataFailedPayload {
  connectionId: string
  error: string
}

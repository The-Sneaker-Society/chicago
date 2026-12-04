import { gql } from "apollo-server-core";

const chatTypeDefs = gql`
  enum MessageSenderType {
    USER
    MEMBER
  }

  enum MessageType {
    TEXT
    PRICE_PROPOSAL
    CHANGE_ORDER_PROPOSAL
  }

  type PriceProposalMetadata {
    price: Float
    checkoutUrl: String
    checkoutSessionId: String
    expiresAt: String
    status: String
    changeOrderId: ID
    changeOrderType: String
    title: String
    description: String
    evidencePhotos: [String!]
  }

  type Chat {
    id: ID!
    name: String!
    contractId: ID
    contract: Contract
    member: Member!
    user: User!
    messages: [Message!]!
  }

  type Message {
    id: ID!
    chatId: String!
    content: String!
    senderId: String!
    createdAt: String!
    senderType: MessageSenderType!
    type: MessageType
    metadata: PriceProposalMetadata
  }

  input CreateChatInput {
    name: String!
    userId: String!
  }

  input CreateMessageInput {
    chatId: String!
    content: String!
    senderType: MessageSenderType!
    type: MessageType
    price: Float
    checkoutUrl: String
  }

  input SubscribeToChatInput {
    chatId: ID!
  }

  type Query {
    messages: [Message!]!
    getChatById(chatId: ID!): Chat!
  }

  type Mutation {
    createChat(data: CreateChatInput): Boolean!
    createMessage(data: CreateMessageInput): Message!
    proposePriceInChat(contractId: ID!, price: Float!): Message!
  }

  type Subscription {
    subscribeToChat(data: SubscribeToChatInput): Message!
    messageUpdated(data: SubscribeToChatInput): Message!
    hello: String!
  }
`;

export default chatTypeDefs;

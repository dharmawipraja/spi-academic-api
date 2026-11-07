import { connectOwner } from '../src/db/client.ts'

// For what the app role may not do: emptying tables, and the demo reset's audit cleanup.
// Its own file, so setup.ts loads nothing a test might want to mock (helpers.ts pulls in argon2).
export const ownerDb = connectOwner()

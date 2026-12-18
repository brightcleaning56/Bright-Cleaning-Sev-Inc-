// First name only, for greetings in outbound emails and texts.
// The system should never say a customer's full name in a message.
function firstNameOf(name) {
  return String(name || '').trim().split(/\s+/)[0] || '';
}
module.exports = { firstNameOf };

export default function handler(_request, response) {
  response.status(200).json({ total: 10 });
}

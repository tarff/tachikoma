// The stand-in Ollama server (release 12c plan, step 21), started as `node tests/standin/ollama.mjs <port>`. It is
// tests/standin/llama.mjs, which tells the two apart by the name of the file Node was started with; that file's header
// says what each answers, and its modes and files, named here TACHI_TEST_STANDIN_OLLAMA and
// TACHI_TEST_STANDIN_OLLAMA_*.
import "./llama.mjs";

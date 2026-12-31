---
layout: layouts/post.njk
title: "Tuning RAG Retrieval Without Touching the Embedding Model"
date: 2026-12-31
description: "Compare keyword and vector search across 24 queries and see how hybrid ranking changes which passages reach an LLM without reindexing your documents."
excerpt: "A passage ranked seventh in keyword search and fourteenth in vector search. Combining the two rankings brought it up to fourth. We'll use Eris and EmbeddingGemma to reproduce the result and measure how often changing the ranking helps across 24 queries."
tags:
- posts
- tutorials
- artificial intelligence
- RAG
- embeddings
- hybrid search
---
When you use **retrieval-augmented generation (RAG)** to answer questions about technical documentation, finding the right document is often only part of the problem. A single page of a CLI reference can describe dozens of command-line options. If you split that page into chunks and pass the first five search results to a large language model (LLM), you can end up with several chunks from the right page and still miss the one that explains the option you need.

In this article, we'll look at how to improve retrieval without changing the embedding model or reindexing the documents. We'll compare keyword search with vector search and see how combining them affects which passages reach the LLM.

How well each approach works depends on your documents and the queries your users run. A CLI reference spells an option the same way every time, which gives keyword search an advantage if you know its name. In a collection of support tickets, a dozen people might describe the same problem in a dozen different ways.

In [How I Built a Confluence Crawler](/posts/2026-05-22-How-I-Built-a-Confluence-Crawler/), I wrote about extracting documentation from Confluence and preparing it for indexing. We'll use a public GitHub repository here so you can run the same searches against exactly the same documents.

We'll use the GitHub connector in [Eris](https://github.com/gkoos/eris), an open-source search engine written in Go, to index the project's own documentation. We'll generate the embeddings locally using [EmbeddingGemma](https://gemma.ai/models/embeddinggemma/) and run 24 queries with six different retrieval configurations. Half the queries are command-line option names. For the other half, we'll describe what we want to do as if we didn't know those options existed.

We'll measure how often the expected option appears in the first five results and how far down the list we have to go to find it. We'll also read the passages to see whether they explain how to use the option.

## Setting up the experiment

We'll run the queries with the Eris CLI and serve EmbeddingGemma locally with `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp). Eris stores the index in a SQLite file, so there's no database server to install. The commands below use Bash and assume you're starting in an empty directory.

### Installing Eris and llama.cpp

Download the `eris_1.13.1_` archive for your platform from the [Eris v1.13.1 release](https://github.com/gkoos/eris/releases/tag/v1.13.1) and extract the `eris` executable to a directory on your `PATH`. The [installation guide](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/docs/users/installation.md) covers the different platforms. You can skip the separate `eris-mcp` download since we'll be reading the search results directly from the CLI.

For llama.cpp, download the appropriate binary archive from [build b13435](https://github.com/ggml-org/llama.cpp/releases/tag/b13435). For example, on an x86-64 Ubuntu machine, use `llama-b13435-bin-ubuntu-x64.tar.gz`. Extract the entire archive and add the directory containing `llama-server` to your `PATH`, keeping the bundled libraries alongside the executable.

```bash
eris --version
llama-server --version
```

### Authenticating with GitHub

The Eris repository is public, but indexing it anonymously ran into GitHub's API rate limit. The connector makes a separate request for each Markdown file, and the 61 files in this version of the repository are enough to exhaust the [anonymous allowance of 60 requests per hour](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).

Eris reads a GitHub access token from the `GITHUB_TOKEN` environment variable. If you already have one set, you can skip this step. Otherwise, the easiest way to get a token is to install the [GitHub CLI](https://cli.github.com/) and sign in with your browser. On macOS with Homebrew, for example, run the following commands.

```bash
brew install gh
gh auth login --hostname github.com --web
gh auth status
```

On Linux, follow the [installation instructions for your distribution](https://github.com/cli/cli/blob/trunk/docs/install_linux.md), then run the same two `gh auth` commands. We'll use `gh auth token` when we run the indexer, so you won't have to copy a token into a configuration file.

### Running EmbeddingGemma locally

We'll use the 8-bit quantized version of [EmbeddingGemma-300M](https://huggingface.co/ggml-org/embeddinggemma-300M-GGUF). The download URL includes the model repository's commit hash so we can get the same file even if the authors update the model.

```bash
curl -fL -o embeddinggemma-300M-Q8_0.gguf \
  https://huggingface.co/ggml-org/embeddinggemma-300M-GGUF/resolve/0f741b5a6585bd53aeb15cd1372c56f2a0f65e12/embeddinggemma-300M-Q8_0.gguf

llama-server --model ./embeddinggemma-300M-Q8_0.gguf \
  --alias embeddinggemma-300m --embeddings \
  --host 127.0.0.1 --port 47983 --parallel 1 \
  --ctx-size 2048 --batch-size 2048 --ubatch-size 2048
```

Leave the server running and open a second terminal in the same directory. We'll use the model to generate one embedding for each chunk when we build the index. Later, when we run a vector or hybrid search, Eris will use the same model to generate an embedding for the query.

### Configuring Eris

Save the following as `config.yaml` in the working directory. Eris reads this file for both indexing and querying, which saves us having to pass the same set of command-line options every time we run a search.

```yaml
db:
  path: ./full.db
embedding:
  provider: openai-compatible
  base_url: http://127.0.0.1:47983/v1
  model: embeddinggemma-300m
  dimension: 768
  batch_size: 1
  document_prefix: "title: none | text: "
  query_prefix: "task: search result | query: "
```

The `openai-compatible` setting tells Eris which API to use when talking to the local `llama-server` process. Embedding requests go to `127.0.0.1`, so you don't need an OpenAI account or an API key.

EmbeddingGemma uses different prefixes for documents and search queries. For example, one of our benchmark questions becomes `task: search result | query: Can I read the paragraphs on either side of a search hit?` before it's sent to the model. Keep the space at the end of each prefix inside the quotes, since Eris appends the text directly to it.

### Indexing the repository

We'll pin the GitHub source to the same commit as the Eris v1.13.1 release. Indexing `main` would make it difficult to reproduce the results, since even a small change to the documentation can affect the ranking.

```bash
commit=f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb
GITHUB_TOKEN="${GITHUB_TOKEN:-$(gh auth token --hostname github.com)}" \
  eris index --config config.yaml --source "docs:github=gkoos/eris@$commit"

eris stats --config config.yaml --source docs --json
eris stats --config config.yaml
```

Here, `docs` is the name we've given the source. The connector indexes Markdown files across the entire repository, including the changelog and the Markdown files used in the tests. The first `stats` command lets you check the `commitSha` against the value above. The second should report **61 documents and 507 chunks**, with a 768-dimensional embedding for each chunk.

## Running our first query

Suppose a search returns a chunk of text that starts halfway through a set of instructions. You'd like to read the preceding paragraph as well, but you don't know what Eris calls this feature or which option to use.

Let's ask the question in plain English and retrieve five chunks using the default search mode, `hybrid`, which combines keyword and vector search. The `--explain` flag adds ranking details to the JSON response.

```bash
eris query --config config.yaml --mode hybrid --top-k 5 --explain --json \
  --q "Can I read the paragraphs on either side of a search hit?"
```

If you look at the `chunkText` field of the fourth result, you'll find a [section of the documentation called *Context Expansion*](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/docs/users/query-examples.md#context-expansion). It shows how to use `--expand 1` to include one additional chunk on either side of each match. This is exactly the example we'd want the LLM to have in its prompt.

To see where the same example ranks in each search, rerun the query with `--mode lexical` and then with `--mode vector`. Increase `--top-k` to 50 for both runs so we can see results beyond the first five.

| Search mode | Position of the example | Included in the first five results? |
| --- | ---: | --- |
| Keyword search (BM25) | 7 | No |
| Vector search | 14 | No |
| Hybrid search | 4 | Yes |

How did a passage that came seventh in one search and fourteenth in the other end up in fourth place? If we'd simply merged the first five results from each search, the passage wouldn't have appeared in either list.

By default, Eris considers up to 50 candidates from each search before returning the five chunks we asked for. We'll come back to this example and use the scores to work out how the passage moved up the list.

## What counts as finding the answer?

For the question we just ran, we'll count a search as successful if at least one of the first five chunks contains `--expand`. We could check for the specific example we found in fourth place, but the [CLI reference](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/docs/reference/cli.md#ranking-and-results) also explains what `--expand` does. If a search returned that explanation instead, we'd still have enough information to answer the question.

Each row below gives us two queries for the same option. The first is a lookup by name. The second describes the task the user wants to complete.

| Query by option name | Query in plain English |
| --- | --- |
| `--candidate-k` | How can I widen the shortlist before the two rankings are combined? |
| `--max-per-page` | How do I stop one document dominating my search results? |
| `--expand` | Can I read the paragraphs on either side of a search hit? |
| `--source-weight` | How do I make results from one repository count more than others? |
| `--skip-embeddings` | How can I build a text only index without computing vectors? |
| `--only` | How can I refresh a single configured source without deleting the others? |
| `--rebuild-discard` | How do I abandon a partially built replacement database? |
| `--fail-if-stale` | Can I make my CI job fail when the crawl is newer than the index? |
| `--facets` | Can I get a breakdown of matching documents by author? |
| `--alpha` | How do I give keyword matches more influence than semantic similarity? |
| `--group` | How do I return only the best passage from each file? |
| `--rebuild-publish` | How do I switch over to the finished staged index? |

We'll score the two columns separately. Someone looking up a familiar option may type its exact name, while a new user is more likely to describe what they're trying to do.

### Running the same query with different settings

We'll run each query six times with 50 candidates per search and a limit of five results. For hybrid search we'll vary the weight given to keyword matches using `--alpha`. We'll also try *reciprocal rank fusion* (RRF), which uses the positions of the chunks in the two lists.

The Bash function below keeps the common settings in one place. Run it in the terminal you used to build the index so the `search` function is available for the examples that follow.

```bash
search() {
  eris query --config config.yaml --candidate-k 50 --top-k 5 \
    --explain --json --q "$1" "${@:2}"
}

for q in '--expand' 'Can I read the paragraphs on either side of a search hit?'
do
  search "$q" --mode lexical
  search "$q" --mode vector
  search "$q" --mode hybrid --fusion weighted --alpha 0.7
  search "$q" --mode hybrid --fusion weighted --alpha 0.5
  search "$q" --mode hybrid --fusion weighted --alpha 0.3
  search "$q" --mode hybrid --fusion rrf --rrf-k 60
done
```

For each response, we'll read the `results` array in order and record the `rank` of the first chunk whose `chunkText` contains the complete option name. A simple substring search for `--expand` would also match a hypothetical `--expand-all`.

To reproduce both results tables without going through 144 JSON responses by hand, <a href="./benchmark.mjs" download="benchmark.mjs">download the benchmark script</a> and save it alongside `config.yaml`. With Node.js installed and `llama-server` still running, the following command runs the same Eris queries and writes the tables to `results.md`. The script uses only Node's built-in modules.

```bash
node benchmark.mjs > results.md
```

### Measuring how far down the list we have to go

**Hit rate at five (Hit@5)** tells us how often we found the option anywhere in the first five results. If we find it for 10 of the 12 questions, our hit rate is 10/12, or about 83%. The obvious limitation is that moving every answer from fifth place to first wouldn't change that figure at all.

We can count how often the first result contains the option, but that still gives us no credit for moving an answer from fifth place to second. **Mean reciprocal rank (MRR@5)** takes the position of the first match into account. We divide 1 by its rank and use 0 if none of the first five chunks contains the option. We then average those values over the 12 queries in each column.

For the default hybrid search, the first chunk containing `--expand` came third when we searched for the flag itself and fourth when we asked the question in plain English. Here's how we score the question across search modes.

| Search mode | First match in the top five | Hit@5 | First result contains the option | Reciprocal rank |
| --- | ---: | ---: | ---: | ---: |
| Keyword | None | 0 | No | 0 |
| Vector | None | 0 | No | 0 |
| Hybrid (α = 0.7) | 4 | 1 | No | 1/4 = 0.25 |

Keyword search found the example in seventh place, so it gets zero credit here. With a limit of five chunks, that example never reaches the LLM.

### When a hit is misleading

A chunk can mention the right option and still give us the opposite of the advice we're looking for. For example, when we asked how to build a text-only index without computing vectors, RRF returned a [troubleshooting entry](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/docs/reference/embedding-providers.md) in third place explaining that the index had been built with `--skip-embeddings` and advising us to reindex *without* it. Our scoring rule counted that as a hit.

The reverse can happen too. If one document dominates the search results, `--max-per-page 2` limits it to two chunks, while `--group document` returns only the best chunk from each document. Either could solve the problem, but a passage that only mentions `--group document` gets no credit for that question. That's why we'll look at some of the actual passages when we compare the scores.

## What each search gets wrong

Vector search returned the [tuning guide](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/docs/users/querying.md#tune-one-thing-at-a-time) first when we asked how to stop one document dominating the results. Keyword search missed the guide in its first five results but found a sequence diagram explaining how Eris updates its index.

### Why did we get an architecture diagram?

If you run the following query using the `search` function we defined earlier, you'll find the diagram in the `chunkText` field of the second result. It's worth looking at the Markdown source here, since one detail that's fairly obvious in the source disappears when GitHub renders the diagram.

```bash
search "How do I stop one document dominating my search results?" --mode lexical
```

The [diagram](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/docs/contributors/architecture.md#trace-an-incremental-write) uses single letters as aliases for the components involved in updating the index. Here are the lines that refer to the indexer.

```text
participant I as Indexer
S->>I: Normalise and preflight sources
S->>I: Load documents, warnings and gaps
I-->>S: Document inputs and retention information
```

The word *I* appears once in our question and four times in this extract. When you read the diagram, you see a component labelled *Indexer*. When Eris indexes the Markdown file, it sees every occurrence of the alias as well.

Eris uses SQLite's full-text search extension (FTS5) for keyword searches. For a query like this one, Eris [joins the individual search terms with `OR`](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/internal/db/fts.go), so a chunk can qualify for inclusion by matching just one of them. FTS5 then uses BM25 to rank the matches. One of the factors BM25 takes into account is how common a term is across the collection. A term that occurs in relatively few chunks can contribute more to the score than one that appears throughout the documentation.

We can check how much difference that single letter makes by removing it from the question and leaving everything else alone. For comparison, we'll also try the shorter query you might type into a search box.

```bash
search "How do stop one document dominating my search results?" --mode lexical
search "stop one document dominating search results" --mode lexical
```

| Query | Indexing sequence diagram | Tuning guide |
| --- | ---: | ---: |
| Original question | 2 | Outside the top five |
| Remove only `I` | Outside the top five | Outside the top five |
| Shorter query | Outside the top five | 2 |

Removing *I* pushed the diagram out of the first five results, but we still hadn't retrieved a chunk containing `--max-per-page`. Only the shorter query brought the tuning guide into second place.

### What does the embedding know about a command-line option?

Vector search found the tuning guide with the original question, including the word *I*. To see what it matched, run the same query again with `--mode vector` and look at the first row of the troubleshooting table in the top result.

```bash
search "How do I stop one document dominating my search results?" --mode vector
```

| Symptom | Try |
| --- | --- |
| One long document dominates | `--group document` or `--max-per-page 2` |

When we built the index, EmbeddingGemma converted each chunk into a vector of 768 numbers. At query time, Eris asks the same model to generate a vector for the question and compares it with the stored vectors using [*cosine similarity*](https://en.wikipedia.org/wiki/Cosine_similarity). This measures how closely the directions of two vectors line up. The chunk containing the table above had the highest similarity to our question out of all 507 chunks in the index.

With only 507 chunks in our index, we can afford to compare the query vector with every stored embedding. I covered how approximate nearest neighbor search works on much larger collections in [The Database Zoo: Vector Databases and High-Dimensional Search](/posts/2025-11-25-The-Database-Zoo-Vector-Databases-and-High-Dimensional-Search/).

Now suppose we've come across `--candidate-k` in a command and want to look up what it does. We already know exactly how to spell the option, so we can use its name as the entire query.

```bash
search "--candidate-k" --mode lexical
search "--candidate-k" --mode vector
```

Keyword search returned a passage explaining that each search contributes up to `--candidate-k` chunks and that the default is 50. None of the first five results from vector search contained `--candidate-k`, which gives it a score of zero for this query. Here's what it returned instead.

| Rank | What the passage covers |
| ---: | --- |
| 1 | Performance measurements with `candidateK = 50` |
| 2 | How increasing `candidateK` affects facet counts |
| 3 | How Eris collects candidates for ranking |
| 4 | When the `candidateK` limit applies to facet counts |
| 5 | The API parameter `candidateK` and its default value of 50 |

The fifth result actually answers the question we had in mind. It tells us what the setting controls and gives us the default value. If we were trying to write an Eris command from scratch, though, we'd still have to work out that the API parameter `candidateK` is spelled `--candidate-k` on the command line.

The tuning guide that vector search ranked first for the question about one document dominating the results also explains when to increase `--candidate-k`. Keyword search ranked that chunk third for the exact option name. How should we decide which chunks to keep when the two searches disagree?

## Combining keyword and vector search

Eris can combine the scores from both searches using *weighted fusion*. Alternatively, *reciprocal rank fusion* (RRF) uses the position of each chunk in each list to calculate a new score.

Let's go back to the `--expand 1` example. To see how it reached fourth place, we'll compare its scores with those of a chunk it overtook.

![The same --expand passage ranks seventh among 50 keyword candidates and fourteenth among 50 vector candidates. Weighted fusion puts it fourth in the five returned chunks.](01.svg)

### Weighted fusion

The default setting in Eris gives keyword search 70% of the weight and vector search the remaining 30%. We can run our original query again with these settings specified explicitly and look at the scores of the last two results.

```bash
q="Can I read the paragraphs on either side of a search hit?"

eris query --config config.yaml --q "$q" \
  --mode hybrid --fusion weighted --alpha 0.7 \
  --candidate-k 50 --top-k 5 --explain --json
```

The fifth result is a Go code snippet from the [API documentation](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/docs/integrators/go-api.md). Use the `chunkId` fields of the fourth and fifth results to locate both passages in the individual rankings.

```bash
eris query --config config.yaml --q "$q" \
  --mode lexical --candidate-k 50 --top-k 50 --json

eris query --config config.yaml --q "$q" \
  --mode vector --candidate-k 50 --top-k 50 --json
```

| Passage | Keyword rank | Vector rank | Hybrid rank |
| --- | ---: | ---: | ---: |
| `--expand 1` example | 7 | 14 | 4 |
| Go code snippet | 3 | Outside the first 50 | 5 |

The Go snippet ranked third in keyword search but missed the vector shortlist. To see how much that cost it, look at the scores in the hybrid response.

BM25 scores and cosine similarity values use different scales, so adding them together directly would make it difficult to control how much influence each search has. Eris [normalizes the scores](https://github.com/gkoos/eris/blob/f99dbc0f23715ae22a1752bb59ff62ea6af2e6cb/internal/query/query.go#L528) separately for each list of candidates. In this example, the highest score in each list becomes 1 and the lowest becomes 0. A chunk missing from a list gets no contribution from that search.

The `lexicalScore` and `vectorScore` fields already contain the normalized values. To calculate `fusedScore`, Eris multiplies the first by `alpha` and the second by `1 - alpha`, then adds the two together. I've rounded the figures below to four decimal places.

| Passage | Keyword contribution | Vector contribution | Final score |
| --- | ---: | ---: | ---: |
| `--expand 1` example | 0.7 × 0.5853 = 0.4097 | 0.3 × 0.4624 = 0.1387 | **0.5484** |
| Go code snippet | 0.7 × 0.7457 = 0.5220 | 0.3 × 0 = 0 | **0.5220** |

The Go snippet had a lead of about 0.1123 after we applied the keyword weight. The extra 0.1387 from vector search was enough for the user guide to overtake it. Once Eris sorted all the candidates by their combined scores, only three chunks scored higher than the guide.

You might expect the example to move further up the list if we gave vector search more weight. Let's try that by reducing `--alpha` and keeping the candidate lists the same.

```bash
for alpha in 0.5 0.3
do
  eris query --config config.yaml --q "$q" \
    --mode hybrid --fusion weighted --alpha "$alpha" \
    --candidate-k 50 --top-k 5 --explain --json
done
```

| Keyword weight | Score of the `--expand 1` example | Score needed for fifth place | Position |
| ---: | ---: | ---: | --- |
| 0.7 | 0.5484 | 0.5220 | Fourth |
| 0.5 | 0.5239 | 0.5239 | Fifth |
| 0.3 | 0.4993 | 0.6286 | Outside the top five |

The guide gained ground on the Go snippet, but the new weights also favored chunks that scored highly in vector search. There were 13 of those ahead of the guide in the vector ranking. At `--alpha 0.3`, the guide still beats the snippet comfortably, but five other passages now score at least 0.6286.

### Reciprocal rank fusion

Reciprocal rank fusion lets us combine the two lists using only the rank of each chunk in each list. This is useful when we trust the order in which a search returns its results but don't know how much significance to attach to the difference between two scores.

For each list a chunk appears in, we add `1 / (k + rank)` to its score. The constant `k` controls how much of an advantage we give the first few results. For example, with a value of 1, the first result contributes 1/2 and the tenth contributes 1/11. With the Eris default of 60, those contributions are much closer together at 1/61 and 1/70.

```bash
eris query --config config.yaml --q "$q" \
  --mode hybrid --fusion rrf --rrf-k 60 \
  --candidate-k 50 --top-k 5 --explain --json
```

We can calculate the score for the user guide directly from the positions we recorded earlier. The Go snippet only appears in the keyword results, so there's just one term in its calculation.

```text
User guide   1 / (60 + 7) + 1 / (60 + 14) = 0.02843889
Go snippet   1 / (60 + 3)                 = 0.01587302
```

The user guide comes fourth again, this time with a `fusedScore` of approximately 0.02844. Comparing that value with the 0.5484 we got from weighted fusion tells us very little, since the two formulas produce scores on different scales. For our purposes, what matters is where the passage ends up relative to the other candidates.

Although both methods put the example fourth, they agreed on only two of the other four chunks. How often did those differences affect our chances of finding the option across all 24 queries?

## Comparing the results across all 24 queries

Switching from the default weighted search to reciprocal rank fusion doubled the number of plain-English questions for which the first result contained the option we were looking for. If we'd only measured how often the option appeared in the first five results, we'd have missed this difference entirely. Both configurations scored 100% on that measure.

### Searching in plain English

We asked 12 questions without using the names of the options. The counts below show how many times each configuration found the expected flag.

| Search configuration | Hits in the top five | Hits in first place | MRR@5 |
| --- | ---: | ---: | ---: |
| Keyword | 10/12 | 4/12 | 0.556 |
| Vector | 8/12 | 5/12 | 0.542 |
| Weighted, α = 0.7 (default) | 12/12 | 4/12 | 0.597 |
| Weighted, α = 0.5 | 12/12 | 7/12 | 0.707 |
| Weighted, α = 0.3 | 10/12 | 5/12 | 0.600 |
| RRF, k = 60 | 12/12 | 8/12 | 0.778 |

Even without the option names, keyword search found the expected flag for 10 questions. Vector search found it for eight, although it put it first more often.

Tuning the weights on the `--expand` example alone would have led us in the wrong direction. Reducing `--alpha` from 0.7 to 0.5 pushed that example from fourth to fifth place, yet increased first-place hits from four to seven across the 12 questions without losing a single hit in the top five.

With RRF, four questions improved compared with the default settings and two got worse. For the remaining six, the first occurrence of the expected option stayed in exactly the same position. We can see the difference by looking at two questions we've already used.

| Question | Default hybrid rank | RRF rank |
| --- | ---: | ---: |
| How do I stop one document dominating my search results? | 4 | 1 |
| How can I widen the shortlist before the two rankings are combined? | 2 | 4 |

For the first question, both searches found exactly the same row in the tuning guide. If we passed all five chunks to the LLM, that row would be in the prompt either way. If we only had room for one chunk, switching to RRF would determine whether the LLM got to see it at all.

### Searching by option name

Keyword search found all 12 options when we used their names as queries. Giving both searches equal weight produced the highest MRR@5, even though one of the options dropped out of the first five results altogether.

| Search configuration | Hits in the top five | Hits in first place | MRR@5 |
| --- | ---: | ---: | ---: |
| Keyword | 12/12 | 7/12 | 0.732 |
| Vector | 11/12 | 7/12 | 0.750 |
| Weighted, α = 0.7 (default) | 11/12 | 8/12 | 0.778 |
| Weighted, α = 0.5 | 11/12 | 8/12 | 0.792 |
| Weighted, α = 0.3 | 12/12 | 7/12 | 0.764 |
| RRF, k = 60 | 11/12 | 7/12 | 0.750 |

Equal weighting and RRF both missed `--only`. With RRF, we got a much better result when we left the option name out of the query entirely.

```bash
eris query --config config.yaml --mode hybrid --fusion rrf --rrf-k 60 \
  --candidate-k 50 --top-k 5 --explain --json --q "--only"

eris query --config config.yaml --mode hybrid --fusion rrf --rrf-k 60 \
  --candidate-k 50 --top-k 5 --explain --json \
  --q "How can I refresh a single configured source without deleting the others?"
```

Every one of the first five results for `--only` contained the English word *only*. The first result was a section called *Search only what a person wrote*, which explains how to filter search results by author. None of the five passages mentioned the command-line option.

When we described the task, the first result contained `eris index --config FILE [--only ID ...] [OPTIONS]` and four of the five passages mentioned `--only`. The longer question told the search engine we wanted to update an index, something the option name alone couldn't convey.

If we were building a search box for looking up CLI options, we'd have a good reason to keep keyword search as our baseline. For someone asking questions about how to use Eris, RRF looks more promising on this set of queries. Which of those results matters more depends on what people actually type into the search box and how many passages we can use.

## What should you check first?

The first thing I'd check when a search fails is whether the passage I expected to find made it into either list of candidates. If you're working on a documentation assistant, a good place to start is a handful of questions people have already asked in support tickets. Where someone answered a question with a link to the documentation, find the paragraph that explains the solution and run the search using the original wording of the ticket.

Suppose the paragraph comes twelfth in keyword search and eighth in vector search, but misses the five chunks you pass to the LLM. Try a few values of `--alpha` and compare them with RRF. Keep `--top-k` at five so you can tell whether you improved the ranking or simply gave the answer more room to fit.

If the paragraph is missing from both lists, changing the weights won't help. One way to find out whether you're discarding it too early is to increase `--candidate-k` from 50 to 100. For the individual searches, set `--top-k` to 100 as well so you can inspect the full lists. If the paragraph now appears, rerun the hybrid query with `--candidate-k 100 --top-k 5`. This lets you check whether considering more candidates actually improves what goes into the prompt.

It's also worth reading the indexed text alongside the original document. Suppose a troubleshooting guide uses an error message as a section heading and explains how to fix it in the paragraph below. If the heading ends up at the end of one chunk and the instructions at the beginning of the next, searching for the exact error message can give you a perfectly good match that leaves out the entire solution. Before changing the way you split the documents and rebuilding the index, you can try `--expand 1` to see whether including the neighboring chunks helps. Bear in mind that you're now sending more text to the LLM even though the number of ranked results hasn't changed.

There's a limit to what we can conclude from the 24 queries in this article. We used the same hand-written queries to compare the settings and report the results, and we've seen how a passage can get full credit for mentioning the right option while advising us to do the opposite of what we asked. For a production system, I'd set aside a separate set of questions before tuning anything. Once I'd picked a configuration, I'd compare it with the original on those questions and have someone familiar with the documentation judge whether the returned passages contained enough information to answer each one.

## Conclusion

With the same 507 document embeddings, switching from default weighted fusion to RRF doubled first-place hits on the plain-English questions from four to eight. Both configurations found the expected option for all twelve questions within the first five results.

If your interface suggests a single command-line option as the user types, that difference matters. If you're passing five chunks to an LLM, we'd need a separate experiment to find out whether the change improved the answers it generated.

For the `--expand` example, we know exactly what changed. Combining the rankings put the instructions in the prompt without increasing our five-chunk budget.

That's why it's worth looking a little further down the results list before you go to the trouble of changing the embedding model and reindexing your documents. In this case, both searches had already found the answer. We were throwing it away.

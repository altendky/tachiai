// A small C interface over Bergamot's BlockingService for the Rust engine
// (#1751). Translation runs on the calling thread; the Rust side serializes
// each model's calls, and every model shares one service, whose
// translations take turns. Nothing here logs, keeps or writes the text it translates: the
// service's own cache is off (cacheSize 0) and its logger is off.

#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include "common/logging.h"
#include "sentencepiece/src/sentencepiece_trainer.h"
#include "translator/byte_array_util.h"
#include "translator/parser.h"
#include "translator/response.h"
#include "translator/response_options.h"
#include "translator/service.h"

using namespace marian::bergamot;

// Marian can train a SentencePiece vocabulary when a model has none; the
// translator only loads existing vocabularies, so the trainer is not built in.
// This definition stands in for it and always refuses.
namespace sentencepiece {
util::Status SentencePieceTrainer::Train(absl::string_view, SentenceIterator *, std::string *) {
  return util::Status(util::StatusCode::kUnimplemented, "training is not built in");
}
}  // namespace sentencepiece

struct tachiai_translator {
  std::shared_ptr<TranslationModel> model;
};

namespace {

enum Status : int {
  kOk = 0,
  kModelLoad = 1,
  kTranslate = 2,
};

// The process's one service. Bergamot's service registers Marian's named
// loggers, so a second one cannot start while another exists; models
// loaded together (two, when translating through English, #950) share
// this one. It is made on first use and never destroyed, so no model
// outlives it.
BlockingService &shared_service() {
  static BlockingService *const service = [] {
    BlockingService::Config config;
    config.cacheSize = 0;
    config.logger.level = "off";
    return new BlockingService(config);
  }();
  return *service;
}

// The shared service translates one batch at a time.
std::mutex &service_turn() {
  static std::mutex turn;
  return turn;
}

char *copy_bytes(const std::string &text) {
  char *out = static_cast<char *>(std::malloc(text.size() == 0 ? 1 : text.size()));
  if (out != nullptr && !text.empty()) std::memcpy(out, text.data(), text.size());
  return out;
}

}  // namespace

extern "C" {

// Loads a model from its files. `config` holds the decoder options (YAML)
// without file paths. Returns null and sets *status on failure.
tachiai_translator *tachiai_translator_new(const char *config, const char *model, const char *shortlist,
                                           const char *source_vocabulary, const char *target_vocabulary,
                                           int *status) {
  try {
    // A failed check throws instead of aborting the process.
    marian::setThrowExceptionOnAbort(true);
    shared_service();
    auto translator = std::make_unique<tachiai_translator>();
    MemoryBundle memory;
    memory.models.emplace_back(loadFileToMemory(model, 256));
    memory.shortlist = loadFileToMemory(shortlist, 64);
    auto source = std::make_shared<AlignedMemory>(loadFileToMemory(source_vocabulary, 64));
    if (std::strcmp(source_vocabulary, target_vocabulary) == 0) {
      memory.vocabs = {source, source};
    } else {
      memory.vocabs = {source, std::make_shared<AlignedMemory>(loadFileToMemory(target_vocabulary, 64))};
    }
    translator->model = std::make_shared<TranslationModel>(parseOptionsFromString(config, /*validate=*/false),
                                                           std::move(memory), /*replicas=*/1);
    *status = kOk;
    return translator.release();
  } catch (...) {
    *status = kModelLoad;
    return nullptr;
  }
}

// Translates `count` texts (UTF-8, with their byte lengths). On success each
// output is a buffer from malloc holding output_lengths[i] bytes, which the
// caller frees with tachiai_translator_free_text.
int tachiai_translator_translate(tachiai_translator *translator, const char *const *inputs, const size_t *lengths,
                                 size_t count, char **outputs, size_t *output_lengths) {
  try {
    std::vector<std::string> sources;
    sources.reserve(count);
    for (size_t i = 0; i < count; ++i) sources.emplace_back(inputs[i], lengths[i]);
    ResponseOptions options;
    options.HTML = false;
    options.qualityScores = false;
    options.alignment = false;
    std::vector<ResponseOptions> responseOptions(count, options);
    std::vector<Response> responses;
    {
      std::lock_guard<std::mutex> turn(service_turn());
      responses = shared_service().translateMultiple(translator->model, std::move(sources), responseOptions);
    }
    if (responses.size() != count) return kTranslate;
    for (size_t i = 0; i < count; ++i) {
      outputs[i] = copy_bytes(responses[i].target.text);
      output_lengths[i] = responses[i].target.text.size();
      if (outputs[i] == nullptr) {
        for (size_t j = 0; j <= i; ++j) std::free(outputs[j]);
        return kTranslate;
      }
    }
    return kOk;
  } catch (...) {
    return kTranslate;
  }
}

void tachiai_translator_free_text(char *text) { std::free(text); }

void tachiai_translator_free(tachiai_translator *translator) { delete translator; }

}  // extern "C"

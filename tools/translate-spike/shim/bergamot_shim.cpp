// Thin C interface over bergamot-translator for the #1751 spike.
//
// workers == 0 uses BlockingService (translation on the calling thread);
// workers > 0 uses AsyncService with that many worker threads and model
// replicas.

#include <cstdlib>
#include <cstring>
#include <future>
#include <memory>
#include <string>
#include <vector>

#include "translator/parser.h"
#include "translator/response.h"
#include "translator/response_options.h"
#include "translator/service.h"

using namespace marian::bergamot;

namespace {

char *dup_string(const std::string &text) {
  char *out = static_cast<char *>(std::malloc(text.size() + 1));
  std::memcpy(out, text.c_str(), text.size() + 1);
  return out;
}

}  // namespace

struct bt_engine {
  std::unique_ptr<BlockingService> blocking;
  std::unique_ptr<AsyncService> async;
  std::shared_ptr<TranslationModel> model;
};

extern "C" {

bt_engine *bt_engine_new(const char *config_yaml, size_t workers, char **error) {
  try {
    auto engine = std::make_unique<bt_engine>();
    auto options = parseOptionsFromString(config_yaml, /*validate=*/false);
    if (workers == 0) {
      BlockingService::Config config;
      config.logger.level = "off";
      engine->blocking = std::make_unique<BlockingService>(config);
      engine->model = std::make_shared<TranslationModel>(options, /*replicas=*/1);
    } else {
      AsyncService::Config config;
      config.numWorkers = workers;
      config.logger.level = "off";
      engine->async = std::make_unique<AsyncService>(config);
      engine->model = engine->async->createCompatibleModel(options);
    }
    return engine.release();
  } catch (const std::exception &exception) {
    if (error) *error = dup_string(exception.what());
    return nullptr;
  }
}

int bt_translate(bt_engine *engine, const char *const *inputs, size_t count, char **outputs, char **error) {
  try {
    ResponseOptions options;
    options.HTML = false;
    options.qualityScores = false;
    options.alignment = false;
    if (engine->blocking) {
      std::vector<std::string> sources(inputs, inputs + count);
      std::vector<ResponseOptions> responseOptions(count, options);
      auto responses = engine->blocking->translateMultiple(engine->model, std::move(sources), responseOptions);
      for (size_t i = 0; i < count; ++i) outputs[i] = dup_string(responses[i].target.text);
    } else {
      std::vector<std::promise<Response>> promises(count);
      std::vector<std::future<Response>> futures;
      futures.reserve(count);
      for (auto &promise : promises) futures.push_back(promise.get_future());
      for (size_t i = 0; i < count; ++i) {
        auto *promise = &promises[i];
        engine->async->translate(
            engine->model, std::string(inputs[i]),
            [promise](Response &&response) { promise->set_value(std::move(response)); }, options);
      }
      for (size_t i = 0; i < count; ++i) outputs[i] = dup_string(futures[i].get().target.text);
    }
    return 0;
  } catch (const std::exception &exception) {
    if (error) *error = dup_string(exception.what());
    return 1;
  }
}

void bt_free_string(char *text) { std::free(text); }

void bt_engine_free(bt_engine *engine) { delete engine; }

}  // extern "C"

# --- Settings ---
# UI language: ru (default) or en.
UI_LANG   ?= ru
export UI_LANG

# Input image for `make blur` / `make crop` (relative to the repo or test/img).
FILE ?=
BLUR ?= 0.08
BORDER ?= 16

HELP_COLOR = \033[36m
RESET_COLOR = \033[0m

# Localized message lookup for the active UI_LANG (ru or en).
msg = $(MSG_$(1)_$(if $(filter ru,$(UI_LANG)),ru,en))

MSG_usage_en   := Usage:
MSG_usage_ru   := Использование:
MSG_targets_en := Targets:
MSG_targets_ru := Цели:
MSG_arg_en     := <target>
MSG_arg_ru     := <цель>
MSG_need_file_en := Pass FILE=<image path>
MSG_need_file_ru := Укажите FILE=<путь к изображению>

default: help

.PHONY: install
install: ## 📦 Install dependencies :: 📦 Установить зависимости
	npm install

.PHONY: check
check: ## ✅ Typecheck, test and build :: ✅ Типы, тесты и сборка
	npm run check

.PHONY: typecheck
typecheck: ## 🔎 Typecheck only :: 🔎 Проверить типы
	npm run typecheck

.PHONY: test
test: ## 🧪 Run unit tests :: 🧪 Запустить юнит-тесты
	npm test

.PHONY: build
build: ## 🔨 Build the userscript :: 🔨 Собрать userscript
	npm run build
	@echo "✅ Собрано: $(CURDIR)/dist/ultrawide-crop.user.js"

.PHONY: blur
blur: ## 🌫️ Blur a new image → next imgN.blur.png :: 🌫️ Размыть новое изображение → следующий imgN.blur.png
	@test -n "$(FILE)" || { echo "$(call msg,need_file)"; exit 1; }
	npm run blur -- "$(FILE)" --new --blur $(BLUR) --border $(BORDER)

.PHONY: crop
crop: ## ✂️ Run cropping on FILE → *.ref.png :: ✂️ Прогнать кадрирование по FILE → *.ref.png
	@test -n "$(FILE)" || { echo "$(call msg,need_file)"; exit 1; }
	npm run crop -- "$(FILE)"

.PHONY: clean
clean: ## 🧹 Remove build output :: 🧹 Удалить dist
	@rm -rf dist

.PHONY: help
help: ## 📖 Show this help :: 📖 Показать справку
	@awk -v col="$(HELP_COLOR)" -v res="$(RESET_COLOR)" \
		-v usage="$(call msg,usage)" -v targets="$(call msg,targets)" \
		-v arg="$(call msg,arg)" -v lang="$(if $(filter ru,$(UI_LANG)),ru,en)" \
		'BEGIN { \
			FS = ":.*##"; \
			printf "%s\n  make %s%s%s\n\n%s\n", usage, col, arg, res, targets \
		} \
		/^[a-zA-Z_-]+:.*##/ { \
			count++; \
			names[count] = $$1; \
			split($$2, parts, " *:: *"); \
			help[$$1] = (lang == "ru" && parts[2] != "") ? parts[2] : parts[1]; \
			if (length($$1) > max_len) max_len = length($$1); \
		} \
		END { \
			for (i = 1; i <= count; i++) { \
				tname = names[i]; \
				printf "  %s%-*s%s  %s\n", col, max_len, tname, res, help[tname] \
			} \
		}' $(MAKEFILE_LIST)

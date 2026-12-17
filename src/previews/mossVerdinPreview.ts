import { MossVerdinForm } from '../renderer/src/avatar/MossVerdinForm'
import { bootPreview } from './previewCommon'

bootPreview((canvas, opts) => new MossVerdinForm(canvas, opts))

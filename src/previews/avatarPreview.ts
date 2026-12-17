import { AvatarPersonaForm } from '../renderer/src/avatar/AvatarPersonaForm'
import { bootPreview } from './previewCommon'

bootPreview((canvas, opts) => new AvatarPersonaForm(canvas, opts))
